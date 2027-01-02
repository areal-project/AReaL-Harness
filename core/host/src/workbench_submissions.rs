//! 后台提交复用 Host journal 的准入/结算事务；Core 仍拥有操作与原始回执。
use super::*;
use areal_protocol::submissions::ExpectedSubmission;
use serde::de::DeserializeOwned;

pub(super) const METHODS: &[&str] = &[
    "areal/agent/delegate",
    "areal/agent/spawn",
    "areal/blob/release",
    "areal/channel/reply",
    "areal/context/compact",
    "areal/conversation/unarchive",
    "areal/execution/apply",
    "areal/execution/cancel",
    "areal/goal/clear",
    "areal/goal/create",
    "areal/goal/pause",
    "areal/goal/resume",
    "areal/goal/update",
    "areal/hook/acknowledge",
    "areal/interaction/respond",
    "areal/mcp/extension/call",
    "areal/permissions/forget",
    "areal/plan/update",
    "areal/plugin/auth",
    "areal/plugin/auth/configure",
    "areal/plugin/component/configure",
    "areal/plugin/connection",
    "areal/plugin/development/link",
    "areal/plugin/development/unlink",
    "areal/plugin/hooks/configure",
    "areal/plugin/importArchive",
    "areal/plugin/setup",
    "areal/plugin/userConfig/set",
    "areal/process/acknowledgeCleanup",
    "areal/process/closeStdin",
    "areal/process/resize",
    "areal/process/start",
    "areal/process/terminate",
    "areal/process/write",
    "areal/provider/probe",
    "areal/provider/remove",
    "areal/provider/upsert",
    "areal/queue/pause",
    "areal/queue/remove",
    "areal/queue/reorder",
    "areal/queue/resume",
    "areal/queue/steer",
    "areal/queue/update",
    "areal/server/drain",
    "areal/server/gc",
    "areal/server/modelConfiguration/apply",
    "areal/side/close",
    "areal/side/create",
    "areal/side/start",
    "areal/task/cancel",
    "areal/task/create",
    "areal/task/delete",
    "areal/task/pause",
    "areal/task/resume",
    "areal/task/resumeRun",
    "areal/task/runNow",
    "areal/task/stopRun",
    "areal/task/update",
    "areal/thread/archive",
    "areal/thread/closeResources",
    "areal/thread/configure",
    "areal/thread/fork",
    "areal/thread/prediction",
    "areal/thread/start",
    "areal/thread/tools/attach",
    "areal/tool/acknowledge",
    "areal/turn/enqueue",
    "areal/turn/start",
    "areal/turn/submit",
    "areal/workflow/start",
    "areal/workgroup/cancel",
    "areal/workgroup/revise",
    "areal/workgroup/start",
    "thread/start",
    "turn/interrupt",
    "turn/start",
    "turn/steer",
];

fn digest<T: DeserializeOwned + serde::Serialize>(params: &Value) -> Option<String> {
    let typed: T = serde_json::from_value(params.clone()).ok()?;
    Some(areal_local_service::storage::digest(
        &serde_json::to_vec(&typed).ok()?,
    ))
}
fn request_digest(method: &str, params: &Value, caps: &Value) -> Option<String> {
    use areal_protocol::{desktop as d, tasks as t};
    match method {
        "areal/thread/start" => digest::<d::ThreadStart>(params),
        "areal/turn/start" | "areal/turn/enqueue" => digest::<d::TurnStart>(params),
        "areal/turn/submit" => digest::<d::TurnSubmitParams>(params),
        "areal/thread/configure" => digest::<d::ConfigureThread>(params),
        "areal/thread/fork" => digest::<d::ForkThread>(params),
        "areal/side/start" => digest::<d::SideStart>(params),
        "areal/side/create" => digest::<d::SideCreate>(params),
        "areal/side/close" => digest::<d::SideClose>(params),
        "areal/queue/steer" => digest::<d::QueueSteer>(params),
        "areal/process/start" => digest::<d::ProcessStart>(params),
        "areal/process/write"
        | "areal/process/resize"
        | "areal/process/closeStdin"
        | "areal/process/terminate" => Some(areal_local_service::storage::digest(
            &serde_json::to_vec(&json!({"id":params["id"],
                "action":method.rsplit('/').next()?,"arguments":params}))
            .ok()?,
        )),
        "turn/steer" => {
            let input: Vec<areal_protocol::Input> =
                serde_json::from_value(params["input"].clone()).ok()?;
            Some(areal_local_service::storage::digest(
                &serde_json::to_vec(&json!({"threadId":params["threadId"],
                "expectedTurnId":params["expectedTurnId"],"input":input}))
                .ok()?,
            ))
        }
        "areal/task/create" => digest::<t::TaskCreate>(params),
        "areal/task/update" => digest::<t::TaskUpdate>(params),
        "areal/task/pause" | "areal/task/resume" | "areal/task/cancel" | "areal/task/delete" => {
            digest::<t::TaskControl>(params)
        }
        "areal/task/runNow" => digest::<t::TaskRunNow>(params),
        "areal/channel/reply" => digest::<t::ChannelReply>(params),
        _ if caps["methodSemantics"][method]["receipt"] == "management" => {
            let mut params = params.clone();
            if !areal_protocol::plugin_runtime::FULL_MANAGEMENT_RECEIPT_PARAMS.contains(&method) {
                params.as_object_mut()?.remove("requestId");
            }
            Some(areal_local_service::storage::digest(
                &serde_json::to_vec(&params).ok()?,
            ))
        }
        _ => None,
    }
}
fn semantic(method: &str, params: &Value) -> Result<String> {
    Ok(areal_local_service::storage::digest(&serde_json::to_vec(
        &json!([method, params]),
    )?))
}
fn request_id(params: &Value) -> Result<&str> {
    let id = params["requestId"].as_str().context("INVALID_PARAMS")?;
    uuid::Uuid::parse_str(id).context("INVALID_PARAMS")?;
    Ok(id)
}
fn entry_id(entry: &Value) -> Option<&str> {
    entry["operationId"]
        .as_str()
        .or_else(|| entry["params"]["requestId"].as_str())
}
pub(super) async fn find(host: &Host, project: &str, id: &str) -> Result<Option<Value>> {
    let (_, snapshot) = host.journal.native_snapshot(project).await?;
    Ok(snapshot["outcomes"].get(id).cloned().or_else(|| {
        snapshot["pending"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| entry_id(row) == Some(id))
            .cloned()
    }))
}
#[derive(Clone, Copy)]
enum Channel<'a> {
    Lease(&'a str),
    Shared,
    #[cfg(test)]
    ReadFixture(&'a dyn Fn(&str, &Value) -> Value),
}

fn pending_read() -> Value {
    json!({"confirmed":false,"state":"unconfirmed"})
}

async fn rpc(
    host: &Host,
    project: &str,
    channel: Channel<'_>,
    method: &str,
    params: Value,
) -> Result<Value> {
    match channel {
        #[cfg(test)]
        Channel::ReadFixture(reply) => Ok(reply(method, &params)),
        Channel::Lease(lease) => {
            host.schedules
                .connections
                .workbench_request(host, project, lease, method, params)
                .await
        }
        Channel::Shared => {
            let scope = host.schedules.connections.shared_identity(host, project)?;
            host.schedules
                .connections
                .shared_workbench_request(
                    host,
                    project,
                    (&scope.0, &scope.1, &scope.2),
                    method,
                    params,
                )
                .await
        }
    }
}
async fn capabilities(host: &Host, project: &str, channel: Channel<'_>) -> Result<Value> {
    let response = rpc(
        host,
        project,
        channel,
        "areal/capabilities",
        json!({"apiVersion":"areal.core.v1"}),
    )
    .await?;
    ensure!(
        response.get("error").is_none() && response["result"]["methodSemantics"].is_object(),
        "CORE_INCOMPATIBLE"
    );
    Ok(response["result"].clone())
}
fn wire_params(method: &str, params: &Value) -> Value {
    let mut wire = params.clone();
    wire.as_object_mut().unwrap().remove("previousItems");
    if method == "areal/agent/spawn" {
        wire.as_object_mut().unwrap().remove("threadId");
        wire.as_object_mut().unwrap().remove("requestId");
    }
    wire
}
fn result_of(receipt: &Value) -> Value {
    receipt
        .get("result")
        .cloned()
        .or_else(|| receipt["response"].get("result").cloned())
        .unwrap_or(Value::Null)
}
fn failed(receipt: &Value) -> bool {
    receipt["status"] == "failed"
        || receipt["response"].get("error").is_some()
        || receipt.get("error").is_some()
}
fn outcome(entry: &Value, receipt: &Value) -> Value {
    let result = result_of(receipt);
    let failure = receipt
        .get("error")
        .or_else(|| receipt["response"].get("error"));
    let mut operation = receipt
        .get("operation")
        .cloned()
        .unwrap_or_else(|| entry["operation"].clone());
    let thread = if entry["method"] == "areal/agent/spawn" {
        result.get("threadId")
    } else {
        entry["params"]
            .get("threadId")
            .or_else(|| receipt.get("threadId"))
            .or_else(|| result.get("threadId"))
            .or_else(|| result["thread"].get("id"))
    };
    let task = entry["params"]
        .get("taskId")
        .or_else(|| receipt.get("taskId"))
        .or_else(|| {
            if entry["method"]
                .as_str()
                .is_some_and(|method| method.starts_with("areal/task/"))
            {
                result.get("id")
            } else {
                None
            }
        });
    if matches!(
        entry["method"].as_str(),
        Some("areal/thread/start" | "areal/thread/fork" | "areal/side/start" | "areal/side/create")
    ) {
        if let Some(id) = thread {
            operation["target"] = json!({"kind":"thread","threadId":id});
        }
    } else if entry["method"] == "areal/task/create"
        && let Some(id) = task
    {
        operation["target"] = json!({"kind":"task","taskId":id});
    }
    let mut value = json!({"accepted":receipt["accepted"]!=false,"status":if failed(receipt){"failed"}else{"completed"},"operation":operation,
        "method":entry["method"],"rustOwner":true,"rustSemantic":entry["rustSemantic"],"coreScope":entry["coreScope"]});
    if receipt["accepted"] == false {
        value["admissionState"] = json!("notAdmitted");
    }
    if let Some(id) = thread {
        value["threadId"] = id.clone();
    }
    if let Some(id) = task {
        value["taskId"] = id.clone();
    }
    if let Some(id) = result.get("turnId").or_else(|| result["turn"].get("id")) {
        value["turnId"] = id.clone();
    }
    for field in ["sourceThreadId", "parentThreadId"] {
        if let Some(id) = entry["params"].get(field) {
            value[field] = id.clone();
        }
    }
    if entry["method"] == "turn/steer"
        && let Some(input) = entry["params"].get("input")
    {
        value["input"] = input.clone();
    }
    if entry["method"] == "areal/side/close" {
        value["cleanupConfirmed"] = json!(result["cleanupConfirmed"] == true);
    }
    if matches!(
        entry["method"].as_str(),
        Some("areal/workgroup/start" | "areal/workgroup/revise" | "areal/workflow/start")
    ) && result["id"].is_string()
    {
        value["workgroupId"] = result["id"].clone();
        value["planRevision"] = receipt
            .get("planRevision")
            .cloned()
            .unwrap_or_else(|| result["record"]["planRevision"].clone());
    }
    if entry["params"]["creationAdmission"].is_object() {
        value["creationAdmission"] = entry["params"]["creationAdmission"].clone();
    }
    if let Some(digest) = entry.get("digest") {
        value["digest"] = digest.clone();
    }
    if let Some(error) = failure {
        value["error"] = json!({"code":error["code"],"message":"Core operation failed"});
        value["message"] = json!("Core operation failed");
    }
    if matches!(
        entry["method"].as_str(),
        Some(
            "areal/queue/update"
                | "areal/queue/pause"
                | "areal/queue/resume"
                | "areal/queue/remove"
                | "areal/queue/reorder"
        )
    ) && result["revision"].is_u64()
    {
        value["result"] = json!({"revision":result["revision"]});
    }
    value
}
fn read_result(entry: &Value) -> Value {
    if entry.get("status").is_none() {
        return pending_read();
    }
    let mut value = json!({"confirmed":true,"accepted":entry["accepted"]!=false,"status":entry["status"],"operation":entry["operation"]});
    if let Some(error) = entry.get("error") {
        value["error"] = error.clone();
        value["message"] = error["message"].clone();
    } else {
        value["result"] = entry["result"].clone();
    }
    value
}
async fn original_receipt(
    host: &Host,
    project: &str,
    channel: Channel<'_>,
    entry: &Value,
    caps: &Value,
) -> Result<Option<Value>> {
    let method = entry["method"].as_str().context("INVALID_PARAMS")?;
    if entry.get("coreScope").is_some() {
        let binding = &caps["features"]["threadCreationJournal"]["binding"];
        let original = &entry["coreScope"]["storeBinding"];
        ensure!(
            binding["identity"].is_string()
                && binding["identity"] == original["identity"]
                && binding["journalEpoch"] == original["journalEpoch"],
            "RESYNC_REQUIRED"
        );
    }
    if method == "areal/workgroup/revise" {
        let response = rpc(
            host,
            project,
            channel,
            "areal/workgroup/read",
            json!({"id":entry["params"]["id"]}),
        )
        .await?;
        if let Some(revision) = response["result"]["record"]["revisions"]
            [entry["params"]["requestId"]
                .as_str()
                .context("INVALID_PARAMS")?]["planRevision"]
            .as_u64()
            && entry["params"]["expectedRevision"]
                .as_u64()
                .and_then(|value| value.checked_add(1))
                == Some(revision)
        {
            return Ok(Some(
                json!({"accepted":true,"status":"completed","planRevision":revision,"result":response["result"]}),
            ));
        }
        return Ok(None);
    }
    let family = caps["methodSemantics"][method]["receipt"].as_str();
    let thread = if family == Some("thread") {
        entry["params"]["threadId"].as_str()
    } else {
        None
    };
    let mut params = json!({"requestId":entry["params"]["requestId"]});
    if let Some(thread) = thread {
        params["threadId"] = json!(thread);
    }
    if method == "areal/thread/start" && entry["params"]["creationAdmission"].is_object() {
        params["creationAdmission"] = entry["params"]["creationAdmission"].clone();
    }
    let response = rpc(host, project, channel, "areal/request/read", params).await?;
    if response.get("error").is_some() {
        return Ok(None);
    }
    let expected = ExpectedSubmission {
        method: method.into(),
        params: entry["params"].clone(),
        operation: Some(entry["operation"].clone()),
        digest: entry["digest"].as_str().map(str::to_owned),
        identity: entry["coreScope"]["storeBinding"]["identity"]
            .as_str()
            .map(str::to_owned),
        strict: false,
    };
    let receipt = areal_protocol::submissions::reconcile(
        &expected,
        &response["result"],
        &caps["features"]["threadCreationJournal"]["binding"],
        thread,
    );
    if receipt.is_none() && method == "areal/queue/steer" {
        return Ok(failed_queue_steer(&expected, &response["result"]));
    }
    if matches!(
        method,
        "areal/process/write"
            | "areal/process/resize"
            | "areal/process/closeStdin"
            | "areal/process/terminate"
    ) {
        if let Some(receipt) = receipt {
            if failed(&receipt) {
                return Ok(Some(receipt));
            }
            let result = result_of(&receipt);
            let Some(operation) = result["operationId"].as_str() else {
                return Ok(None);
            };
            let processes = rpc(
                host,
                project,
                channel,
                "areal/process/list",
                json!({"threadId":entry["params"]["threadId"]}),
            )
            .await?;
            let input = processes["result"]["data"]
                .as_array()
                .and_then(|rows| {
                    rows.iter().find(|row| {
                        (entry["params"].get("id").is_none_or(|id| row["id"] == *id))
                            && row["inputs"].as_array().is_some_and(|inputs| {
                                inputs.iter().any(|input| input["operationId"] == operation)
                            })
                    })
                })
                .and_then(|process| process["inputs"].as_array())
                .and_then(|inputs| {
                    inputs
                        .iter()
                        .find(|input| input["operationId"] == operation)
                });
            if input.is_some_and(|input| input["outcome"] == "succeeded") {
                return Ok(Some(receipt));
            }
            if input.is_some_and(|input| input["outcome"] == "failed") {
                let mut receipt = receipt;
                receipt["status"] = json!("failed");
                receipt["error"] = json!({"message":"Terminal operation failed"});
                return Ok(Some(receipt));
            }
            return Ok(None);
        }
        return Ok(None);
    }
    Ok(receipt)
}

// 旧管理日志按不含 requestId 的参数计算摘要。仅结算与原请求完全匹配的终态错误。
fn failed_queue_steer(expected: &ExpectedSubmission, result: &Value) -> Option<Value> {
    let mut params = wire_params(&expected.method, &expected.params);
    let original = digest::<areal_protocol::desktop::QueueSteer>(&params)?;
    if expected.digest.as_ref() != Some(&original) || expected.identity.is_none() {
        return None;
    }
    params.as_object_mut()?.remove("requestId");
    let management = ExpectedSubmission {
        digest: Some(areal_local_service::storage::digest(
            &serde_json::to_vec(&params).ok()?,
        )),
        strict: true,
        ..expected.clone()
    };
    let mut receipt =
        areal_protocol::submissions::reconcile(&management, result, &Value::Null, None)?;
    if receipt["status"] != "failed" || !receipt["error"].is_object() {
        return None;
    }
    receipt["accepted"] = match receipt["error"]["data"]["outcome"]["kind"].as_str() {
        Some("rejected") => json!(false),
        Some("admitted")
            if receipt["error"]["data"]["outcome"]["operation"] == expected.operation() =>
        {
            json!(true)
        }
        _ => return None,
    };
    Some(receipt)
}

fn error_from_receipt(receipt: &Value, operation: &Value) -> Value {
    let mut error = receipt
        .get("error")
        .cloned()
        .or_else(|| receipt["response"].get("error").cloned())
        .unwrap_or(json!({"code":-32011,"message":"Core operation failed"}));
    if !error["code"].is_number() {
        error["code"] = json!(-32011);
    }
    if receipt["accepted"] == false {
        if !error["data"].is_object() {
            error["data"] = json!({});
        }
        error["data"]["outcome"] = json!({"kind":"rejected"});
        error["data"]["recovery"] = json!({"kind":"none"});
    } else if error["data"]["outcome"].is_null() {
        if !error["data"].is_object() {
            error["data"] = json!({});
        }
        error["data"]["outcome"] = json!({"kind":"admitted","operation":operation});
        error["data"]["recovery"] = json!({"kind":"queryOriginal"});
    }
    error
}

pub(super) async fn reconcile(
    host: &Rc<Host>,
    project: &str,
    lease: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    reconcile_channel(host, project, Channel::Lease(lease), method, params).await
}

pub(super) async fn reconcile_shared(
    host: &Rc<Host>,
    project: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    reconcile_channel(host, project, Channel::Shared, method, params).await
}

async fn reconcile_channel(
    host: &Rc<Host>,
    project: &str,
    channel: Channel<'_>,
    method: &str,
    params: Value,
) -> Result<Value> {
    ensure!(METHODS.contains(&method), "FORBIDDEN");
    let id = request_id(&params)?;
    let Some(entry) = find(host, project, id).await? else {
        return Ok(pending_read());
    };
    ensure!(entry["method"] == method, "COMMAND_CONFLICT");
    let settled = entry.get("status").is_some();
    if entry["rustOwner"] != true {
        return Ok(pending_read());
    }
    let mut original = entry.clone();
    if entry["params"].is_object() {
        for (key, value) in params.as_object().context("INVALID_PARAMS")? {
            if let Some(bound) = entry["params"].get(key) {
                ensure!(bound == value, "COMMAND_CONFLICT");
            }
        }
    } else {
        let identity_only = params
            .as_object()
            .context("INVALID_PARAMS")?
            .keys()
            .all(|key| {
                matches!(
                    key.as_str(),
                    "requestId"
                        | "threadId"
                        | "taskId"
                        | "sourceThreadId"
                        | "parentThreadId"
                        | "id"
                )
            });
        ensure!(
            identity_only || entry["rustSemantic"] == semantic(method, &params)?,
            "COMMAND_CONFLICT"
        );
        let mut bound = params;
        for field in ["threadId", "taskId", "sourceThreadId", "parentThreadId"] {
            if let Some(id) = entry.get(field) {
                if let Some(supplied) = bound.get(field) {
                    ensure!(supplied == id, "COMMAND_CONFLICT");
                }
                if method != "areal/thread/start" {
                    bound[field] = id.clone();
                }
            }
        }
        if let Some(binding) = entry.get("creationAdmission") {
            bound["creationAdmission"] = binding.clone();
            bound.as_object_mut().unwrap().remove("threadId");
        }
        if method == "areal/workgroup/revise" {
            bound["id"] = entry["workgroupId"].clone();
            if let Some(revision) = entry["planRevision"]
                .as_u64()
                .and_then(|revision| revision.checked_sub(1))
            {
                bound["expectedRevision"] = json!(revision);
            }
        }
        original["params"] = bound;
    }
    let caps = capabilities(host, project, channel).await?;
    let Some(receipt) = original_receipt(host, project, channel, &original, &caps).await? else {
        return Ok(if settled {
            read_result(&entry)
        } else {
            pending_read()
        });
    };
    if !matches!(receipt["status"].as_str(), Some("completed" | "failed"))
        && receipt.get("result").is_none()
        && receipt.get("response").is_none()
    {
        return Ok(json!({"confirmed":false,"state":receipt["status"]}));
    }
    let mut result = outcome(&original, &receipt);
    if !settled {
        host.journal
            .native_finish(project, &entry, Some(result.clone()))
            .await?;
        host.changed();
    }
    // 结果正文只在本次读取返回，Host journal 只保存可重建的关联投影。
    result["result"] = result_of(&receipt);
    if let Some(error) = receipt
        .get("error")
        .or_else(|| receipt["response"].get("error"))
    {
        result["error"] = error.clone();
    }
    Ok(read_result(&result))
}

pub(super) async fn submit(
    host: &Rc<Host>,
    project: &str,
    lease: &str,
    method: &str,
    params: Value,
    remember: bool,
    reject_known: bool,
) -> Result<Value> {
    submit_channel(
        host,
        project,
        Channel::Lease(lease),
        method,
        params,
        remember,
        reject_known,
    )
    .await
}

pub(super) async fn submit_shared(
    host: &Rc<Host>,
    project: &str,
    method: &str,
    params: Value,
    remember: bool,
) -> Result<Value> {
    submit_result(host, project, Channel::Shared, method, params, remember).await
}

pub(super) async fn submit_desktop_turn(
    host: &Rc<Host>,
    connection: &str,
    source: &str,
    project: &str,
    mut params: Value,
) -> Result<Value> {
    let method = "areal/turn/submit";
    // 旧请求只用原回执核对，不为读取旧请求重新绑定浏览器。
    let prepared = if find(host, project, request_id(&params)?).await?.is_none() {
        Some(
            super::execution_preparation::prepare_core(
                host,
                connection,
                source,
                project,
                method,
                &mut params,
                None,
            )
            .await?,
        )
    } else {
        None
    };
    let channel = prepared
        .as_ref()
        .and_then(|core| core.browser_lease())
        .map_or(Channel::Shared, Channel::Lease);
    let thread = params["threadId"]
        .as_str()
        .context("INVALID_PARAMS")?
        .to_owned();
    let result = submit_result(host, project, channel, method, params, true).await?;
    if let Some(mut core) = prepared {
        core.commit_turn(host, &thread);
    }
    Ok(result)
}

#[derive(Debug)]
pub(super) struct CoreRejection {
    pub request_id: String,
    pub reason: Option<&'static str>,
    display: String,
}

impl std::fmt::Display for CoreRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.display)
    }
}

fn public_rejection_reason(reason: &str, message: &str) -> Option<&'static str> {
    // Core 对已归档线程只返回通用拒绝。仅识别完整标识，冒号后的细节不公开。
    let reason = if reason == "REQUEST_REJECTED" {
        message.split(':').next()?
    } else {
        reason
    };
    [
        "THREAD_ARCHIVED",
        "MODEL_CONTEXT_INCOMPATIBLE",
        "MODEL_MODALITY_INCOMPATIBLE",
        "SOURCE_KIND_UNSUPPORTED",
        "ANCHOR_NOT_FOUND",
        "TURN_NOT_TERMINAL",
        "HISTORY_UNRESOLVED",
        "HISTORY_INTEGRITY",
        "PROFILE_NOT_SUPPORTED",
        "WORKSPACE_READ_UNAVAILABLE",
        "STALE_SELECTION",
        "SELECTION_TOO_LARGE",
        "SIDE_POLICY_VIOLATION",
        "MODEL_REASONING_EFFORT_UNSUPPORTED",
        "INPUT_LIMIT_EXCEEDED",
        "EXECUTION_CONFIGURATION_UNAVAILABLE",
        "CREDENTIAL_UNAVAILABLE",
        "MODEL_CREDENTIAL_UNAVAILABLE",
        "UNSUPPORTED_PROFILE",
        "TOOL_HOST_UNAVAILABLE",
        "SERVICE_BUSY",
        "PERMISSION_DENIED",
    ]
    .into_iter()
    .find(|public| *public == reason)
}

async fn submit_result(
    host: &Rc<Host>,
    project: &str,
    channel: Channel<'_>,
    method: &str,
    params: Value,
    remember: bool,
) -> Result<Value> {
    let id = request_id(&params)?.to_owned();
    let response =
        match submit_channel(host, project, channel, method, params, remember, true).await {
            Ok(response) => response,
            Err(error) => {
                if error.downcast_ref::<crate::wire::Error>().is_some()
                    || super::gateway_owner::settled_failure(&error.to_string())
                {
                    return Err(error);
                }
                if find(host, project, &id)
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|entry| entry.get("status").is_none())
                {
                    anyhow::bail!("SUBMISSION_UNKNOWN");
                }
                return Err(error);
            }
        };
    if let Some(error) = response.get("error") {
        let kind = error["data"]["outcome"]["kind"].as_str();
        if matches!(kind, Some("rejected" | "noMutation")) {
            let message = error["message"].as_str().unwrap_or("Core request rejected");
            let code = if error["code"] == -32010
                && (error["data"]["reason"] == "PROFILE_NOT_SUPPORTED"
                    || message.contains("UNSUPPORTED_PROFILE:"))
            {
                "PROFILE_NOT_SUPPORTED"
            } else if error["code"] == -32009 {
                "TARGET_CHANGED"
            } else if error["code"] == -32004 {
                "RESOURCE_UNAVAILABLE"
            } else {
                "COMMAND_FAILED"
            };
            let failure = if code == "COMMAND_FAILED" {
                crate::wire::error(code, message.chars().take(512).collect::<String>())
            } else {
                anyhow::anyhow!(code)
            };
            // 同键重提被 Host 拒绝不能证明原操作未执行。仅传递与本次 RPC 绑定的 Core 拒绝。
            let data = &error["data"];
            if let Some(reason) = data["reason"].as_str()
                && reason != "REQUEST_CONFLICT"
                && data["recovery"]["kind"] == "none"
            {
                let rejection = CoreRejection {
                    request_id: id,
                    reason: public_rejection_reason(reason, message),
                    display: failure.to_string(),
                };
                return Err(failure.context(rejection));
            }
            return Err(failure);
        }
        anyhow::bail!("SUBMISSION_UNKNOWN");
    }
    response.get("result").cloned().context("INVALID_RESPONSE")
}

pub(super) async fn reconcile_project(
    host: &Rc<Host>,
    project: &str,
    filter_request_id: Option<&str>,
) -> Result<serde_json::Map<String, Value>> {
    let (_, snapshot) = host.journal.native_snapshot(project).await?;
    let pending = snapshot["pending"].as_array().cloned().unwrap_or_default();
    for entry in pending {
        if entry["rustOwner"] != true {
            continue;
        }
        if let Some(wanted) = filter_request_id
            && entry_id(&entry) != Some(wanted)
        {
            continue;
        }
        if let (Some(method), Some(params)) = (entry["method"].as_str(), entry.get("params"))
            && params.is_object()
        {
            let _ = reconcile_shared(host, project, method, params.clone()).await;
        }
    }
    let (_, latest) = host.journal.native_snapshot(project).await?;
    let mut outcomes = serde_json::Map::new();
    if let Some(map) = latest["outcomes"].as_object() {
        for (id, value) in map {
            if filter_request_id.is_some_and(|original| original != id) {
                continue;
            }
            if let Some(projected) = project_outcome(value) {
                outcomes.insert(id.clone(), projected);
            }
        }
    }
    Ok(outcomes)
}

fn project_outcome(value: &Value) -> Option<Value> {
    let source = value.as_object()?;
    let mut out = serde_json::Map::new();
    for key in [
        "method",
        "status",
        "operationId",
        "threadId",
        "turnId",
        "taskId",
        "parentThreadId",
        "sourceThreadId",
        "workgroupId",
        "draftThreadId",
        "taskDraftMessage",
        "taskDraftError",
        "message",
        "admissionState",
    ] {
        if let Some(field) = source.get(key).and_then(Value::as_str) {
            out.insert(key.into(), json!(field));
        }
    }
    for key in ["accepted", "cleanupConfirmed"] {
        if let Some(flag) = source.get(key).and_then(Value::as_bool) {
            out.insert(key.into(), json!(flag));
        }
    }
    if let Some(rev) = source.get("planRevision").and_then(Value::as_u64) {
        out.insert("planRevision".into(), json!(rev));
    }
    if let Some(op) = source.get("operation").filter(|op| {
        op["method"].is_string()
            && op["target"].is_object()
            && matches!(
                op["target"]["kind"].as_str(),
                Some("project" | "thread" | "task")
            )
    }) {
        out.insert("operation".into(), op.clone());
    }
    if out.get("operationId").is_some_and(Value::is_string)
        && out.get("method").is_some_and(Value::is_string)
        && let Some(remote) = source.get("remote").filter(|r| {
            r["method"].is_string()
                && r["capability"].is_string()
                && r["semanticDigest"].is_string()
                && r["target"].is_object()
        })
    {
        out.insert("remote".into(), remote.clone());
    }
    if let Some(input) = source.get("input") {
        out.insert("input".into(), input.clone());
    }
    if let Some(result) = source.get("result") {
        out.insert("result".into(), result.clone());
    }
    Some(Value::Object(out))
}

fn unconfirmed_submission(entry: &Value, id: &str) -> Value {
    json!({"error":{"code":-32011,"message":"原提交结果未知，不会重放","data":{"outcome":{"kind":"unconfirmed","operation":entry["operation"]},"recovery":{"kind":"queryOriginal"},"requestId":id}}})
}

async fn submit_channel(
    host: &Rc<Host>,
    project: &str,
    channel: Channel<'_>,
    method: &str,
    params: Value,
    remember: bool,
    reject_known: bool,
) -> Result<Value> {
    ensure!(METHODS.contains(&method) && params.is_object(), "FORBIDDEN");
    let lease = match channel {
        #[cfg(test)]
        Channel::ReadFixture(_) => unreachable!("只读核对不能提交"),
        Channel::Lease(lease) => {
            host.schedules
                .connections
                .workbench_validate(host, project, lease, method, &params)?;
            Some(lease)
        }
        Channel::Shared => None,
    };
    let _execution = host.execution()?;
    let id = request_id(&params)?.to_owned();
    let semantic = semantic(method, &params)?;
    if let Some(entry) = find(host, project, &id).await? {
        ensure!(
            entry["method"] == method
                && (entry["rustSemantic"] == semantic
                    || (entry["rustSemantic"].is_null() && entry["params"] == params)),
            "COMMAND_CONFLICT"
        );
        let result = reconcile_channel(host, project, channel, method, params).await?;
        if result["confirmed"] != true {
            return Ok(unconfirmed_submission(&entry, &id));
        }
        if reject_known {
            return Ok(
                json!({"error":{"code":-32602,"message":"请求标识已使用，请核对原提交；不会重复执行。","data":{"outcome":{"kind":"rejected"},"recovery":{"kind":"none"},"requestId":id}},"sequence":0}),
            );
        }
        // 已结算的关联事实不等于原结果正文仍可读取，不能伪造成功返回值。
        if result.get("error").is_none() && result["result"].is_null() {
            return Ok(
                json!({"error":{"code":-32011,"message":"原提交已受理，结果正文暂不可读","data":{"outcome":{"kind":"admitted","operation":entry["operation"]},"recovery":{"kind":"queryOriginal"},"requestId":id}},"sequence":0}),
            );
        }
        return Ok(if let Some(error) = result.get("error") {
            json!({"error":error_from_receipt(&json!({"error":error,"accepted":result["accepted"]}),&entry["operation"]),"sequence":0})
        } else {
            json!({"result":result["result"],"sequence":0})
        });
    }
    let caps = capabilities(host, project, channel).await?;
    super::session_commands::check_queue_steer_target(&caps, method, &params)?;
    ensure!(
        caps["methodSemantics"][method]["effect"] == "mutation",
        "FORBIDDEN"
    );
    host.schedules
        .connections
        .workbench_core_admit(host, project, lease, method, &params)
        .await?;
    let scope = match channel {
        #[cfg(test)]
        Channel::ReadFixture(_) => unreachable!("只读核对不能提交"),
        Channel::Lease(lease) => host
            .schedules
            .connections
            .workbench_identity(host, project, lease)?,
        Channel::Shared => host.schedules.connections.shared_identity(host, project)?,
    };
    let wire = wire_params(method, &params);
    let expected = ExpectedSubmission {
        method: method.into(),
        params: params.clone(),
        operation: None,
        digest: None,
        identity: None,
        strict: false,
    };
    let mut entry = json!({"method":method,"params":params,"operation":expected.operation(),"rustOwner":true,"rustSemantic":semantic,
        "coreScope":{"serviceId":scope.0,"generation":scope.1,"connectionId":scope.2,"storeBinding":caps["features"]["threadCreationJournal"]["binding"]}});
    if let Some(digest) = request_digest(method, &wire, &caps) {
        entry["digest"] = json!(digest);
    }
    host.admission()?;
    host.journal
        .native_admit(project, entry.clone(), true)
        .await?;
    host.changed();
    let response = rpc(host, project, channel, method, wire).await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            if let Ok(Some(receipt)) = original_receipt(host, project, channel, &entry, &caps).await
                && (matches!(receipt["status"].as_str(), Some("completed" | "failed"))
                    || receipt.get("result").is_some())
            {
                let settled = outcome(&entry, &receipt);
                host.journal
                    .native_finish(project, &entry, Some(settled))
                    .await?;
                return Ok(if failed(&receipt) {
                    json!({"error":error_from_receipt(&receipt,&entry["operation"]),"sequence":0})
                } else {
                    json!({"result":result_of(&receipt),"sequence":0})
                });
            }
            return Err(error);
        }
    };
    if let Some(error) = response.get("error") {
        if matches!(
            error["data"]["outcome"]["kind"].as_str(),
            Some("rejected" | "noMutation")
        ) {
            // RPC 由连接按序号配对，若 Core 另附的操作标识冲突，保留原日志等待核对。
            if error["data"]
                .get("requestId")
                .is_some_and(|value| value != &id)
            {
                return Ok(unconfirmed_submission(&entry, &id));
            }
            host.journal.native_finish(project, &entry, None).await?;
        }
        return Ok(response);
    }
    let result = response.get("result").context("INVALID_RESPONSE")?;
    let remember = remember
        || matches!(
            method,
            "areal/workgroup/start" | "areal/workgroup/revise" | "areal/workflow/start"
        );
    let receipt = json!({"accepted":true,"status":"completed","result":result});
    host.journal
        .native_finish(project, &entry, remember.then(|| outcome(&entry, &receipt)))
        .await?;
    host.changed();
    Ok(response)
}

/// Authoritative `Host.journal` domain namespace (`B2`) keyed by
/// `(authenticated_principal_id, canonical_host_or_project_scope, request_id)`.
pub(crate) mod domain_journal {
    use super::*;
    use crate::domains::schema::DomainGrant;
    use crate::journal::DomainJournalLookup;

    #[derive(Clone, Debug)]
    pub(crate) struct DomainSubmissionKey {
        pub principal_id: String,
        pub canonical_scope: String,
        pub request_id: String,
    }

    impl DomainSubmissionKey {
        pub fn new(
            principal_id: impl Into<String>,
            canonical_scope: impl Into<String>,
            raw_request_id: &str,
        ) -> Result<Self> {
            let principal_id = principal_id.into();
            let canonical_scope = canonical_scope.into();
            ensure!(
                !principal_id.is_empty() && !canonical_scope.is_empty(),
                "INVALID_PARAMS"
            );
            let parsed = uuid::Uuid::parse_str(raw_request_id).context("INVALID_PARAMS")?;
            Ok(Self {
                principal_id,
                canonical_scope,
                request_id: parsed.to_string(),
            })
        }

        pub fn record_scope_key(&self) -> String {
            format!("domainsV1:{}:{}", self.principal_id, self.canonical_scope)
        }
    }

    #[derive(Clone, Debug)]
    pub(crate) struct DomainSubmissionBinding {
        pub domain: String,
        pub method: String,
        pub target: Option<String>,
        pub canonical_payload_sha256: String,
        pub required_grant: DomainGrant,
        pub execution_identity: Value,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(crate) enum DomainAdmissionOutcome {
        /// Newly admitted in `Host.journal` as `unknown` prior to handler side effects.
        Admitted(Rc<()>),
        /// Existing key had a different `(domain, method, target, canonical_payload_sha256)` -> `CONFLICT` (0 execution).
        Conflict,
        /// Existing key had identical `(domain, method, target, canonical_payload_sha256)` -> `reject_known` (0 execution).
        RejectKnown { settled: bool },
    }

    #[derive(Clone, Debug)]
    pub(crate) enum DomainSettlement {
        Accepted {
            result: Value,
        },
        Rejected {
            code: String,
            message: String,
            no_mutation: bool,
        },
    }

    #[derive(Clone, Debug)]
    pub(crate) enum DomainReceiptLookup {
        NotFound,
        UnknownIncomplete,
        Record {
            domain: String,
            method: String,
            required_grant: DomainGrant,
            target: Option<String>,
            canonical_payload_sha256: String,
            entry: Value,
        },
    }

    /// Recursively canonicalizes JSON object key ordering before hashing so semantically identical
    /// JSON payloads produce the exact same SHA-256 while any field mutation alters the digest.
    fn canonicalize_json(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let sorted: serde_json::Map<String, Value> = map
                    .iter()
                    .map(|(k, v)| (k.clone(), canonicalize_json(v)))
                    .collect();
                Value::Object(sorted)
            }
            Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
            other => other.clone(),
        }
    }

    pub(crate) fn canonical_payload_sha256(payload: &Value) -> Result<String> {
        let canonical = canonicalize_json(payload);
        Ok(areal_local_service::storage::digest(&serde_json::to_vec(
            &canonical,
        )?))
    }

    type CompleteBinding = (String, String, DomainGrant, Option<String>, String);

    fn has_complete_binding(entry: &Value) -> Option<CompleteBinding> {
        let domain = entry["domain"].as_str()?.to_owned();
        let method = entry["method"].as_str()?.to_owned();
        let grant = DomainGrant::from_name(entry["requiredGrant"].as_str()?)?;
        let target = match entry.get("target")? {
            Value::Null => None,
            value => Some(value.as_str()?.to_owned()),
        };
        let sha = entry["canonicalPayloadSha256"].as_str()?.to_owned();
        if !entry["executionIdentity"].is_object()
            || sha.len() != 64
            || !sha.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        Some((domain, method, grant, target, sha))
    }

    /// Enforces `readOnly` rejection at admission BEFORE touching `Host.journal`, then atomically
    /// admits or post-lookup compares `(domain, method, target, canonical_payload_sha256)` (`B2`).
    pub(crate) async fn admit_domain_mutation(
        host: &Host,
        read_only: bool,
        key: &DomainSubmissionKey,
        binding: &DomainSubmissionBinding,
    ) -> Result<DomainAdmissionOutcome> {
        if read_only {
            return Err(crate::wire::staged_error(
                "FORBIDDEN",
                "readOnly",
                "readOnly connection cannot execute domain mutations",
                Some("readOnly".into()),
                false,
            ));
        }
        let execution = host.execution()?;
        let pending_entry = json!({
            "requestId": key.request_id,
            "operationId": key.request_id,
            "domainNamespace": "domainsV1",
            "rustOwner": true,
            "domain": binding.domain,
            "method": binding.method,
            "params": {},
            "target": binding.target,
            "safeSensitiveLocator": binding.target,
            "canonicalPayloadSha256": binding.canonical_payload_sha256,
            "requiredGrant": binding.required_grant.as_str(),
            "executionIdentity": binding.execution_identity,
            "admissionState": "unknown",
            "submissionUnknown": true,
        });
        let scope_key = key.record_scope_key();
        let existing = host
            .journal
            .admit_domain_entry(&scope_key, &key.request_id, pending_entry)
            .await?;
        let Some(existing) = existing else {
            host.changed();
            return Ok(DomainAdmissionOutcome::Admitted(execution));
        };
        let Some((ex_domain, ex_method, _, ex_target, ex_sha)) = has_complete_binding(&existing)
        else {
            return Ok(DomainAdmissionOutcome::Conflict);
        };
        if ex_domain != binding.domain
            || ex_method != binding.method
            || ex_target != binding.target
            || ex_sha != binding.canonical_payload_sha256
        {
            return Ok(DomainAdmissionOutcome::Conflict);
        }
        let settled = matches!(
            existing["admissionState"].as_str(),
            Some("accepted" | "rejected")
        ) && existing["submissionUnknown"] == false;
        Ok(DomainAdmissionOutcome::RejectKnown { settled })
    }

    pub(crate) async fn settle_domain_mutation(
        host: &Host,
        key: &DomainSubmissionKey,
        binding: &DomainSubmissionBinding,
        settlement: DomainSettlement,
    ) -> Result<Value> {
        let mut entry = json!({
            "requestId": key.request_id,
            "operationId": key.request_id,
            "domainNamespace": "domainsV1",
            "rustOwner": true,
            "domain": binding.domain,
            "method": binding.method,
            "params": {},
            "target": binding.target,
            "safeSensitiveLocator": binding.target,
            "canonicalPayloadSha256": binding.canonical_payload_sha256,
            "requiredGrant": binding.required_grant.as_str(),
            "executionIdentity": binding.execution_identity,
            "submissionUnknown": false,
        });
        match settlement {
            DomainSettlement::Accepted { result } => {
                entry["admissionState"] = json!("accepted");
                entry["result"] = result;
            }
            DomainSettlement::Rejected {
                code,
                message,
                no_mutation,
            } => {
                entry["admissionState"] = json!("rejected");
                entry["error"] = json!({
                    "code": code,
                    "message": message,
                    "noMutation": no_mutation,
                });
            }
        }
        let settled = host
            .journal
            .settle_domain_entry(
                &key.record_scope_key(),
                &key.request_id,
                &binding.method,
                &binding.canonical_payload_sha256,
                entry,
            )
            .await?;
        host.changed();
        Ok(settled)
    }

    pub(crate) async fn lookup_domain_receipt(
        host: &Host,
        key: &DomainSubmissionKey,
    ) -> Result<DomainReceiptLookup> {
        match host
            .journal
            .read_domain_entry(&key.record_scope_key(), &key.request_id)
            .await?
        {
            DomainJournalLookup::NotFound => Ok(DomainReceiptLookup::NotFound),
            DomainJournalLookup::IncompleteEvidence => Ok(DomainReceiptLookup::UnknownIncomplete),
            DomainJournalLookup::Found(entry) => {
                let Some((domain, method, required_grant, target, canonical_payload_sha256)) =
                    has_complete_binding(&entry)
                else {
                    return Ok(DomainReceiptLookup::UnknownIncomplete);
                };
                Ok(DomainReceiptLookup::Record {
                    domain,
                    method,
                    required_grant,
                    target,
                    canonical_payload_sha256,
                    entry,
                })
            }
        }
    }

    pub(crate) fn format_receipt_view(command_id: &str, lookup: &DomainReceiptLookup) -> Value {
        match lookup {
            DomainReceiptLookup::NotFound => json!({
                "commandId": command_id,
                "admissionState": "notFound",
                "submissionUnknown": true,
            }),
            DomainReceiptLookup::UnknownIncomplete => json!({
                "commandId": command_id,
                "admissionState": "unknown",
                "submissionUnknown": true,
            }),
            DomainReceiptLookup::Record {
                domain,
                method,
                target,
                canonical_payload_sha256,
                entry,
                ..
            } => {
                let state = match entry["admissionState"].as_str() {
                    Some("accepted") if entry["submissionUnknown"] == false => "accepted",
                    Some("rejected") if entry["submissionUnknown"] == false => "rejected",
                    _ => "unknown",
                };
                let unknown = state == "unknown";
                let mut view = json!({
                    "commandId": command_id,
                    "admissionState": state,
                    "submissionUnknown": unknown,
                    "domain": domain,
                    "method": method,
                    "target": target,
                    "payloadSha256": canonical_payload_sha256,
                });
                if state == "accepted"
                    && let Some(res) = entry.get("result")
                {
                    view["result"] = res.clone();
                }
                if state == "rejected"
                    && let Some(err) = entry.get("error")
                {
                    view["error"] = err.clone();
                }
                view
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn malformed_creation_proof_leaves_native_pending_unchanged() {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(crate::server::schedules::tests::fixture(root.path()));
        let id = uuid::Uuid::new_v4().to_string();
        let method = "areal/thread/start";
        let original = json!({"identity":"owner","journalEpoch":uuid::Uuid::new_v4(),
            "coreInstanceId":uuid::Uuid::new_v4()});
        let params = json!({"requestId":id,"creationAdmission":original});
        let entry = json!({"method":method,"params":params,"rustOwner":true,
            "operation":{"method":method,"requestId":id,"target":{"kind":"project"}},
            "coreScope":{"storeBinding":original}});
        let journal = async || host.journal.native_snapshot("project").await.unwrap();
        host.journal
            .native_admit("project", entry, true)
            .await
            .unwrap();
        let before = journal().await;
        let mut current = original.clone();
        current["coreInstanceId"] = json!(uuid::Uuid::new_v4());
        let mut proof = original.clone();
        proof["requestId"] = json!(id);
        proof["method"] = json!(method);
        proof["status"] = json!("notAdmitted");
        for fault in [
            "missing instance",
            "missing method",
            "wrong method",
            "valid",
        ] {
            let (mut coverage, mut answer) = (current.clone(), proof.clone());
            match fault {
                "missing instance" => {
                    coverage.as_object_mut().unwrap().remove("coreInstanceId");
                }
                "missing method" => {
                    answer.as_object_mut().unwrap().remove("method");
                }
                "wrong method" => answer["method"] = json!("areal/task/create"),
                _ => {}
            }
            let reply = |rpc: &str, request: &Value| match rpc {
                "areal/capabilities" => json!({"result":{"methodSemantics":{},
                    "features":{"threadCreationJournal":{"binding":coverage}}}}),
                "areal/request/read" => {
                    assert_eq!(request, &params);
                    json!({"result":{"data":[],"creationAdmission":answer}})
                }
                other => panic!("unexpected {other}"),
            };
            let read = reconcile_channel(
                &host,
                "project",
                Channel::ReadFixture(&reply),
                method,
                json!({"requestId":id}),
            )
            .await
            .unwrap();
            if fault == "valid" {
                assert_eq!(read["confirmed"], true);
                assert_eq!(read["accepted"], false);
                let (_, settled) = journal().await;
                assert_eq!(settled["pending"], json!([]));
                assert_eq!(settled["outcomes"][&id]["admissionState"], "notAdmitted");
            } else {
                assert_eq!(read["confirmed"], false, "{fault}");
                assert_eq!(read, pending_read(), "{fault}");
                assert_eq!(journal().await, before, "{fault}");
            }
        }
    }

    #[test]
    fn lost_steer_rejection_requires_original_identity_params_and_terminal_outcome() {
        let params = json!({"threadId":"thread","requestId":"request","expectedTurnId":"turn",
            "queueItemId":"item","expectedRevision":2});
        let expected = ExpectedSubmission {
            method: "areal/queue/steer".into(),
            digest: digest::<areal_protocol::desktop::QueueSteer>(&params),
            params: params.clone(),
            operation: None,
            identity: Some("owner".into()),
            strict: false,
        };
        let mut raw = params;
        raw.as_object_mut().unwrap().remove("requestId");
        let mut rows = json!({"data":[{"operation":expected.operation(),"identity":"owner",
            "method":expected.method,"requestId":"request","threadId":"thread","status":"failed",
            "digest":areal_local_service::storage::digest(&serde_json::to_vec(&raw).unwrap()),
            "error":{"data":{"outcome":{"kind":"rejected"}}}}]});
        assert_eq!(
            failed_queue_steer(&expected, &rows).unwrap()["accepted"],
            false
        );
        rows["data"][0]["identity"] = json!("other");
        assert!(failed_queue_steer(&expected, &rows).is_none());
        rows["data"][0]["identity"] = json!("owner");
        rows["data"][0]["error"]["data"]["outcome"]["kind"] = json!("admitted");
        assert!(failed_queue_steer(&expected, &rows).is_none());
        rows["data"][0]["error"]["data"]["outcome"]["operation"] = expected.operation();
        assert_eq!(
            failed_queue_steer(&expected, &rows).unwrap()["accepted"],
            true
        );
        rows["data"][0]["error"]["data"]["outcome"]["kind"] = json!("rejected");
        rows["data"][0]["digest"] = json!("different");
        assert!(failed_queue_steer(&expected, &rows).is_none());
    }

    #[test]
    fn turn_submit_digest_includes_only_supplied_configuration() {
        let mut params = json!({"requestId":"original","threadId":"thread","expectedConfigRevision":1,
            "intent":{"type":"message","input":[{"type":"text","text":"hello"}]}});
        let method = "areal/turn/submit";
        let original = digest::<areal_protocol::desktop::TurnSubmit>(&params).unwrap();
        assert_eq!(
            request_digest(method, &params, &Value::Null),
            Some(original.clone())
        );
        params["parameters"] = json!({"reasoningEffort":"high"});
        let changed = digest::<areal_protocol::desktop::TurnSubmitParams>(&params).unwrap();
        assert_ne!(changed, original);
        assert_eq!(request_digest(method, &params, &Value::Null), Some(changed));
    }

    #[test]
    fn plugin_runtime_receipt_digest_includes_the_original_request_id() {
        let method = "areal/plugin/hooks/configure";
        let params = json!({"requestId":"original","id":"example@market","expectedDigest":"package","definitionDigest":"definition","enabled":true,"trusted":true});
        let caps = json!({"methodSemantics":{(method):{"receipt":"management"}}});
        let expected = areal_local_service::storage::digest(&serde_json::to_vec(&params).unwrap());
        assert_eq!(request_digest(method, &params, &caps), Some(expected));
    }

    #[test]
    fn journal_outcome_keeps_associations_without_result_or_error_body() {
        let entry = json!({"method":"areal/turn/submit","params":{"requestId":"original","threadId":"thread","input":[{"text":"private input"}]},
            "operation":{"method":"areal/turn/submit","requestId":"original","target":{"kind":"thread","threadId":"thread"}},"rustSemantic":"digest","coreScope":{"storeBinding":{"identity":"identity"}}});
        let receipt = json!({"accepted":true,"status":"completed","result":{"threadId":"thread","turnId":"turn","privateBody":"secret"}});
        let projected = outcome(&entry, &receipt);
        assert_eq!(projected["threadId"], "thread");
        assert_eq!(projected["turnId"], "turn");
        assert_eq!(projected["rustSemantic"], "digest");
        assert!(projected.get("params").is_none());
        assert!(projected.get("result").is_none());
        let failed = outcome(
            &entry,
            &json!({"accepted":true,"status":"failed","error":{"code":-1,"message":"credential contents","data":{"secret":"value"}}}),
        );
        assert_eq!(
            failed["error"],
            json!({"code":-1,"message":"Core operation failed"})
        );
        assert_eq!(failed["accepted"], true);
    }

    #[test]
    fn only_independent_negative_receipt_becomes_definite_rejection() {
        let operation = json!({"method":"areal/thread/start","requestId":"original","target":{"kind":"project"}});
        let admitted = error_from_receipt(
            &json!({"accepted":true,"error":{"message":"failed"}}),
            &operation,
        );
        assert_eq!(admitted["data"]["outcome"]["kind"], "admitted");
        assert_eq!(admitted["data"]["recovery"]["kind"], "queryOriginal");
        let rejected = error_from_receipt(
            &json!({"accepted":false,"error":{"message":"absent with proof"}}),
            &operation,
        );
        assert_eq!(rejected["data"]["outcome"]["kind"], "rejected");
        assert_eq!(rejected["data"]["recovery"]["kind"], "none");
    }
}
