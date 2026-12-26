//! 远端 Core 拥有消息与执行；Host 只保存原 Cloud 绑定、提交回执及可重建连接。
use super::{Host, library_store, workbench_submissions, worktree_catalog};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    path::Path,
    rc::{Rc, Weak},
};
use tokio::sync::Mutex;

#[derive(Clone, Debug)]
pub(super) struct Scope {
    pub project: String,
    pub lease: String,
    pub identity: (String, String, String),
}
#[derive(Default)]
pub(super) struct CloudSessions {
    gates: RefCell<BTreeMap<String, Weak<Mutex<()>>>>,
    live: RefCell<BTreeMap<String, Scope>>,
    connecting: RefCell<BTreeSet<String>>,
    last_errors: RefCell<BTreeMap<String, Value>>,
}
struct ConnectingGuard<'a> {
    sessions: &'a CloudSessions,
    host: &'a Host,
    project: String,
}
impl Drop for ConnectingGuard<'_> {
    fn drop(&mut self) {
        if self.sessions.connecting.borrow_mut().remove(&self.project) {
            self.host.changed();
        }
    }
}
fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 512 && !value.contains('\0'))
        .context("INVALID_PARAMS")
}
fn timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn records(home: &Path) -> Result<Vec<Value>> {
    let Some(bytes) = storage::read_bytes(&home.join("cloud-sessions.json"))? else {
        return Ok(vec![]);
    };
    ensure!(
        bytes.len() <= 8 * 1024 * 1024,
        "Cloud session index exceeds limit"
    );
    let rows: Vec<Value> = serde_json::from_slice(&bytes)?;
    ensure!(rows.len() <= 65536, "Cloud session index exceeds limit");
    Ok(rows)
}
fn virtual_id(source: &str, id: &str) -> String {
    format!("cloud-session:{source}:{id}")
}
fn parts(id: &str) -> Result<(&str, &str)> {
    let (source, id) = id
        .strip_prefix("cloud-session:")
        .and_then(|value| value.split_once(':'))
        .context("FORBIDDEN")?;
    crate::wire::request_id(source)?;
    crate::wire::request_id(id)?;
    Ok((source, id))
}
fn core_result(response: Value) -> Result<Value> {
    if let Some(error) = response.get("error") {
        return Err(super::schedule_connection::RpcFailure(error.clone()).into());
    }
    response.get("result").cloned().context("INVALID_RESPONSE")
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum CloudReconnect {
    Reuse,
    Force,
    IfLease(String),
}

/// 每次 Cloud 会话打开时的实时主体授权依据：在拿到每会话 gate 后立刻重验，
/// 避免排队等待门锁期间授权已被撤销却仍执行连接或拆连副作用。
#[derive(Clone)]
pub(super) enum CloudActivationAuth {
    DesktopLocal,
    BrowserDevice {
        device_id: String,
    },
    RemotePeer {
        peer: String,
        grant_revision: Value,
        transport: String,
        kind: super::gateway_owner::TransportKind,
    },
    #[cfg(test)]
    Static(bool),
}

impl CloudActivationAuth {
    fn check(&self, host: &Host, alias: &str, require_submit: bool) -> Result<()> {
        match self {
            Self::DesktopLocal => Ok(()),
            Self::BrowserDevice { device_id } => {
                ensure!(host.loopback.current(Some(device_id.as_str())), "FORBIDDEN");
                if require_submit {
                    ensure!(
                        host.loopback.browser_permits(device_id, "submit"),
                        crate::wire::staged_error(
                            "FORBIDDEN",
                            "cloud_connect",
                            "当前只读权限无法连接或重置云端会话，请使用具备提交权限的设备连接。",
                            None,
                            false,
                        )
                    );
                }
                Ok(())
            }
            Self::RemotePeer {
                peer,
                grant_revision,
                transport,
                kind,
            } => {
                let config = host.remote.snapshot(&host.registry)?;
                ensure!(
                    super::gateway_owner::transport_key(&config["config"], *kind) == *transport,
                    "RESYNC_REQUIRED"
                );
                let Some(grant) = super::gateway_owner::grant(&config["config"], peer) else {
                    return Err(crate::wire::staged_error(
                        "FORBIDDEN",
                        "cloud_connect",
                        "设备授权已变更，请重新连接。",
                        None,
                        false,
                    ));
                };
                ensure!(grant["revision"] == *grant_revision, "GRANT_CHANGED");
                ensure!(
                    super::gateway_owner::grant_allows_project(&grant, alias),
                    "FORBIDDEN"
                );
                if require_submit {
                    let has_submit = grant["capabilities"]
                        .as_array()
                        .is_some_and(|caps| caps.iter().any(|cap| cap == "submit"));
                    ensure!(
                        has_submit,
                        crate::wire::staged_error(
                            "FORBIDDEN",
                            "cloud_connect",
                            "当前只读权限无法连接或重置云端会话，请使用具备提交权限的设备连接。",
                            None,
                            false,
                        )
                    );
                }
                Ok(())
            }
            #[cfg(test)]
            Self::Static(allowed) => {
                if require_submit && !*allowed {
                    return Err(crate::wire::staged_error(
                        "FORBIDDEN",
                        "cloud_connect",
                        "当前只读权限无法连接或重置云端会话，请使用具备提交权限的设备连接。",
                        None,
                        false,
                    ));
                }
                Ok(())
            }
        }
    }
}

impl CloudSessions {
    fn gate(&self, id: &str) -> Rc<Mutex<()>> {
        let mut gates = self.gates.borrow_mut();
        gates.retain(|_, value| value.strong_count() > 0);
        if let Some(gate) = gates.get(id).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Rc::new(Mutex::new(()));
        gates.insert(id.into(), Rc::downgrade(&gate));
        gate
    }
    fn record(&self, host: &Host, source: &str, id: &str) -> Result<Value> {
        let rows = records(&library_store::source_home(host, source)?)?;
        let mut matching = rows.into_iter().filter(|row| row["id"] == id);
        let row = matching.next().context("未知 Cloud 会话")?;
        ensure!(matching.next().is_none(), "Cloud session identity conflict");
        Ok(row)
    }
    fn edit(
        &self,
        host: &Host,
        source: &str,
        id: &str,
        change: impl FnOnce(&mut Value) -> Result<()>,
    ) -> Result<Value> {
        let home = library_store::source_home(host, source)?;
        let mut rows = records(&home)?;
        let mut matching = rows.iter_mut().filter(|row| row["id"] == id);
        let row = matching.next().context("未知 Cloud 会话")?;
        change(row)?;
        let result = row.clone();
        ensure!(matching.next().is_none(), "Cloud session identity conflict");
        library_store::write_json(&home.join("cloud-sessions.json"), &rows)?;
        host.changed();
        Ok(result)
    }
    pub(super) fn is_virtual(id: &str) -> bool {
        parts(id).is_ok()
    }
    pub(super) fn owner(&self, host: &Host, id: &str) -> Result<(String, String, String)> {
        let (source, record) = parts(id)?;
        let row = self.record(host, source, record)?;
        let alias = required(&row, "projectId")?;
        let logical = worktree_catalog::project(host, source, alias)?;
        let grant_alias = host
            .registry
            .remote_bindings(source, std::slice::from_ref(&logical))?
            .into_iter()
            .find(|(id, _)| id == &logical.project_id)
            .context("RESOURCE_UNAVAILABLE")?
            .1;
        Ok((source.into(), logical.project_id, grant_alias))
    }
    pub(super) fn bound_thread(&self, host: &Host, id: &str, thread: &str) -> Result<()> {
        let (source, record) = parts(id)?;
        let row = self.record(host, source, record)?;
        ensure!(row["binding"]["threadId"] == thread, "FORBIDDEN");
        Ok(())
    }
    pub(super) async fn request(
        &self,
        host: &Host,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        self.owner(host, id)?;
        if let Some(thread) = params["threadId"].as_str() {
            self.bound_thread(host, id, thread)?;
        }
        let scope = self.scope(host, id)?;
        self.rpc(host, &scope, method, params).await
    }

    pub(super) fn scope(&self, host: &Host, id: &str) -> Result<Scope> {
        let scope = self.live.borrow().get(id).cloned().ok_or_else(|| {
            crate::wire::staged_error(
                "CLOUD_DISCONNECTED",
                "cloud_connect",
                "云端会话尚未连接，请重新连接。",
                None,
                true,
            )
        })?;
        ensure!(
            host.schedules
                .connections
                .workbench_identity(host, &scope.project, &scope.lease)?
                == scope.identity,
            "RESYNC_REQUIRED"
        );
        Ok(scope)
    }
    pub(super) fn record_failure_for(
        &self,
        host: &Host,
        id: &str,
        expected_lease: Option<&str>,
        error: &anyhow::Error,
    ) {
        if let Some(current) = self.live.borrow().get(id) {
            match expected_lease {
                Some(lease) if current.lease != lease => return,
                None => return,
                _ => {}
            }
        }
        let structured = if let Some(err) = error.downcast_ref::<crate::wire::Error>() {
            let mut value = json!({"code": err.code, "message": err.message});
            if let Some(stage) = err.stage {
                value["stage"] = json!(stage);
            }
            if let Some(detail) = &err.detail {
                value["detail"] = json!(detail);
            }
            if let Some(retryable) = err.retryable {
                value["retryable"] = json!(retryable);
            }
            value
        } else {
            json!({
                "code": super::gateway_owner::error_code(&error.to_string()),
                "message": "云端会话连接失败，请稍后重试。",
                "stage": "cloud_connect",
                "detail": crate::wire::sanitize_detail(&error.to_string()),
                "retryable": true,
            })
        };
        self.last_errors
            .borrow_mut()
            .insert(id.to_owned(), structured);
        host.changed();
    }
    pub(super) fn clear_failure_for(&self, host: &Host, id: &str, expected_lease: Option<&str>) {
        if let Some(lease) = expected_lease
            && self
                .live
                .borrow()
                .get(id)
                .is_some_and(|current| current.lease != lease)
        {
            return;
        }
        if self.last_errors.borrow_mut().remove(id).is_some() {
            host.changed();
        }
    }
    pub(super) fn close_all(&self, host: &Host) {
        let scopes = std::mem::take(&mut *self.live.borrow_mut());
        self.connecting.borrow_mut().clear();
        for scope in scopes.into_values() {
            let _ = host
                .schedules
                .connections
                .workbench_detach(host, &scope.project, &scope.lease);
        }
        host.changed();
    }
    pub(super) async fn activate_authorized(
        &self,
        host: &Rc<Host>,
        id: &str,
        auth: &CloudActivationAuth,
    ) -> Result<Scope> {
        let (scope, _) = self
            .ensure_connected(host, id, CloudReconnect::Reuse, auth)
            .await?;
        Ok(scope)
    }
    /// 原子确保 Cloud 会话已建立远端连接，同会话并发请求在门锁内合并；返回 `(scope, reused)`。
    /// 在获取门锁后实时复核主体与授权：复用健康租约需 observe，新建或拆毁租约必须具备 submit 权限。
    pub(super) async fn ensure_connected(
        &self,
        host: &Rc<Host>,
        id: &str,
        policy: CloudReconnect,
        auth: &CloudActivationAuth,
    ) -> Result<(Scope, bool)> {
        let (_, _, alias) = self.owner(host, id)?;
        let (source, record) = parts(id)?;
        let gate = self.gate(id);
        let _guard = gate.lock().await;
        // 拿到每会话门锁后再次核验主体未撤销且具备 observe 权限。
        auth.check(host, &alias, false)?;
        let row = self.record(host, source, record)?;
        required(&row["binding"], "threadId")?;
        match &policy {
            CloudReconnect::Reuse => {
                if let Ok(scope) = self.scope(host, id) {
                    return Ok((scope, true));
                }
            }
            CloudReconnect::IfLease(failed_lease) => {
                if let Ok(scope) = self.scope(host, id)
                    && scope.lease != *failed_lease
                {
                    // 另一并发请求已换上新的健康租约：直接复用继任者，严禁误拆新连接。
                    return Ok((scope, false));
                }
            }
            CloudReconnect::Force => {}
        }
        // 在任何新建连接或拆毁旧租约前，于门锁内实时复核 submit 授权。
        auth.check(host, &alias, true)?;
        let force_detach = !matches!(policy, CloudReconnect::Reuse);
        match self.connect(host, source, &row, force_detach).await {
            Ok(scope) => {
                self.clear_failure_for(host, id, Some(&scope.lease));
                Ok((scope, false))
            }
            Err(error) => {
                self.record_failure_for(host, id, None, &error);
                Err(error)
            }
        }
    }
    async fn connect(
        &self,
        host: &Rc<Host>,
        source: &str,
        row: &Value,
        reconnect: bool,
    ) -> Result<Scope> {
        let id = required(row, "id")?;
        let project = virtual_id(source, id);
        if !reconnect && let Ok(scope) = self.scope(host, &project) {
            return Ok(scope);
        }
        if self.connecting.borrow_mut().insert(project.clone()) {
            host.changed();
        }
        let _connecting = ConnectingGuard {
            sessions: self,
            host: host.as_ref(),
            project: project.clone(),
        };
        if let Some(previous) = self.live.borrow_mut().remove(&project) {
            let _ = host.schedules.connections.workbench_detach(
                host,
                &previous.project,
                &previous.lease,
            );
        }
        ensure!(
            !row["binding"]["sessionId"]
                .as_str()
                .is_some_and(|id| id.starts_with("ses_")),
            crate::wire::staged_error(
                "CLOUD_UNSUPPORTED_SESSION",
                "cloud_connect",
                "此旧 Cloud 会话需使用原客户端打开",
                None,
                false,
            )
        );
        let base = required(&row["binding"], "baseURL")?;
        let attached = host
            .gateway
            .workbench
            .cloud
            .attach_owned(host, source, &project, &json!({"baseURL":base}))
            .await?;
        let lease = required(&attached, "lease")?.to_owned();
        let identity = host
            .schedules
            .connections
            .workbench_identity(host, &project, &lease)?;
        let scope = Scope {
            project: project.clone(),
            lease,
            identity,
        };
        self.live
            .borrow_mut()
            .insert(project.clone(), scope.clone());
        self.last_errors.borrow_mut().remove(&project);
        host.changed();
        Ok(scope)
    }
    async fn rpc(&self, host: &Host, scope: &Scope, method: &str, params: Value) -> Result<Value> {
        ensure!(
            host.schedules
                .connections
                .workbench_identity(host, &scope.project, &scope.lease)?
                == scope.identity,
            "RESYNC_REQUIRED"
        );
        core_result(
            host.schedules
                .connections
                .workbench_request(host, &scope.project, &scope.lease, method, params)
                .await?,
        )
    }
    async fn submit(
        &self,
        host: &Rc<Host>,
        scope: &Scope,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        core_result(
            workbench_submissions::submit(
                host,
                &scope.project,
                &scope.lease,
                method,
                params,
                true,
                false,
            )
            .await?,
        )
    }
    pub(super) fn dependencies(&self, host: &Host, source: &str) -> Result<Vec<Value>> {
        Ok(records(&library_store::source_home(host, source)?)?.into_iter().filter_map(|row| {
            Some(json!({"projectId":row["projectId"].as_str()?,"threadId":row["binding"]["threadId"].as_str()?}))
        }).collect())
    }
    pub(super) fn catalog(
        &self,
        host: &Host,
        sources: &[crate::shell::NavigationSource],
    ) -> Result<Vec<crate::shell::ShellProject>> {
        use crate::shell::{Attention, ShellProject, Summaries};
        let mut projects = Vec::new();
        for source in sources {
            let rows = match records(&source.core_home) {
                Ok(rows) => rows,
                Err(_) => {
                    eprintln!(
                        "Host Cloud index unavailable: sourceId={}",
                        source.source_id
                    );
                    continue;
                }
            };
            for row in rows {
                let (Some(id), Some(alias), Some(thread)) = (
                    row["id"].as_str(),
                    row["projectId"].as_str(),
                    row["binding"]["threadId"].as_str(),
                ) else {
                    continue;
                };
                if crate::wire::request_id(id).is_err() {
                    continue;
                }
                let Ok(logical) = worktree_catalog::project(host, &source.source_id, alias) else {
                    continue;
                };
                let project = virtual_id(&source.source_id, id);
                let live = self.scope(host, &project).ok();
                let connected = live.is_some();
                let is_connecting = !connected && self.connecting.borrow().contains(&project);
                let last_error = if connected {
                    None
                } else {
                    self.last_errors.borrow().get(&project).cloned()
                };
                let connection_state = if connected {
                    "connected"
                } else if is_connecting {
                    "connecting"
                } else if last_error.is_some() {
                    "error"
                } else {
                    "disconnected"
                };
                let error_text = if connected || is_connecting {
                    Value::Null
                } else if let Some(msg) =
                    last_error.as_ref().and_then(|err| err["message"].as_str())
                {
                    json!(msg)
                } else {
                    json!("Cloud 尚未连接，请重新连接以读取远端历史")
                };
                let summary = serde_json::from_value(json!({
                    "id": thread,
                    "name": row["title"].as_str().unwrap_or("Cloud"),
                    "preview": row["title"].as_str().unwrap_or("Cloud"),
                    "createdAt": row.get("createdAt"),
                    "updatedAt": row.get("updatedAt").or_else(|| row.get("createdAt")),
                    "desktop": {"archived": false},
                    "cloud": {
                        "sessionId": id,
                        "connected": connected,
                        "connectionState": connection_state,
                        "error": error_text,
                        "lastError": last_error,
                    }
                }))?;
                let items = vec![summary];
                projects.push(ShellProject {
                    project_id: project,
                    alias: Some(crate::shell::ProjectAlias {
                        source_id: source.source_id.clone(),
                        project_id: id.into(),
                    }),
                    logical_project_id: Some(logical.project_id),
                    worktree: None,
                    projectless: false,
                    schedule_activation_suppressed: false,
                    workspace_available: None,
                    execution_ready: None,
                    workspace: row["binding"]["cwd"]
                        .as_str()
                        .map(std::path::PathBuf::from)
                        .unwrap_or_else(|| format!("cloud://{id}").into()),
                    state: if connected {
                        "ready"
                    } else if is_connecting {
                        "starting"
                    } else {
                        "unavailable"
                    }
                    .into(),
                    service_generation: live.map(|scope| scope.identity.1),
                    summaries: if connected {
                        Summaries::Fresh { items }
                    } else {
                        Summaries::Cached { items }
                    },
                    attention: Attention::Unknown,
                    task_revision: None,
                    model_catalog_revision: None,
                    kind: Some("cloud".into()),
                });
            }
        }
        Ok(projects)
    }

    pub(super) async fn command(
        &self,
        host: &Rc<Host>,
        source: &str,
        request: &Value,
    ) -> Result<Value> {
        let _: areal_protocol::host::LocalDesktopCloudSessionParams =
            serde_json::from_value(request.clone()).context("INVALID_PARAMS")?;
        host.admission()?;
        let alias = required(request, "projectId")?;
        let _logical = worktree_catalog::project(host, source, alias)?;
        let home = library_store::source_home(host, source)?;
        let operation = required(request, "operation")?;
        let id = if operation == "create" {
            let id = required(request, "requestId")?;
            crate::wire::request_id(id)?;
            id.to_owned()
        } else {
            let thread = required(request, "threadId")?;
            let rows = records(&home)?;
            let mut matching = rows
                .iter()
                .filter(|row| row["projectId"] == alias && row["binding"]["threadId"] == thread);
            let row = matching.next().context("未知 Cloud 会话")?;
            ensure!(matching.next().is_none(), "Cloud session identity conflict");
            required(row, "id")?.to_owned()
        };
        let gate = self.gate(&virtual_id(source, &id));
        let _guard = gate.lock().await;
        if operation == "create" && !records(&home)?.iter().any(|row| row["id"] == id) {
            let settings = host
                .gateway
                .workbench
                .cloud
                .settings(host, source, &json!({"operation":"status"}))
                .await?;
            ensure!(
                settings["tokenConfigured"] == true,
                crate::wire::staged_error(
                    "CLOUD_NOT_CONFIGURED",
                    "cloud_auth",
                    "请先配置 Cloud 地址和 token",
                    None,
                    false,
                )
            );
            let base = format!("{}/{id}/", required(&settings, "baseURL")?);
            let mut rows = records(&home)?;
            ensure!(!rows.iter().any(|row| row["id"] == id), "COMMAND_CONFLICT");
            rows.push(json!({"id":id,"projectId":alias,"title":"Cloud","createdAt":timestamp(),"nativeAdmission":true,"binding":{"baseURL":base,"workspace":id,"createId":id,"threadRequestId":id}}));
            library_store::write_json(&home.join("cloud-sessions.json"), &rows)?;
            host.changed();
        }
        let row = self.record(host, source, &id)?;
        ensure!(row["projectId"] == alias, "COMMAND_CONFLICT");
        if operation == "create" {
            if let Some(thread) = row["binding"]["threadId"].as_str() {
                return Ok(json!({"threadId":thread,"sessionId":id}));
            }
            ensure!(
                row["nativeAdmission"] == true,
                "SUBMISSION_UNKNOWN: 原 Cloud 创建结果待核对，不会重新创建"
            );
            let scope = self.connect(host, source, &row, false).await?;
            let original_id = required(&row["binding"], "threadRequestId")?;
            let created =
                if workbench_submissions::find(host, &scope.project, original_id)?.is_some() {
                    let original = workbench_submissions::reconcile(
                        host,
                        &scope.project,
                        &scope.lease,
                        "areal/thread/start",
                        json!({"requestId":original_id}),
                    )
                    .await?;
                    ensure!(
                        original["confirmed"] == true
                            && original["error"].is_null()
                            && original["result"].is_object(),
                        "SUBMISSION_UNKNOWN"
                    );
                    original["result"].clone()
                } else {
                    let profiles = self
                        .rpc(host, &scope, "areal/profile/list", json!({}))
                        .await?;
                    let profiles = profiles["data"]
                        .as_array()
                        .context("Invalid Cloud Profile catalog")?;
                    ensure!(
                        profiles.len() <= 1,
                        "远端存在多个 Agent Profile，请配置唯一默认运行包"
                    );
                    let caps = self
                        .rpc(
                            host,
                            &scope,
                            "areal/capabilities",
                            json!({"apiVersion":"areal.core.v1"}),
                        )
                        .await?;
                    let mut params = json!({"requestId":original_id});
                    if let Some(profile) = profiles.first() {
                        params["agentProfile"] =
                            json!({"id":profile["id"],"revision":profile["revision"]});
                    }
                    if !caps["features"]["threadCreationJournal"]["binding"].is_null() {
                        params["creationAdmission"] =
                            caps["features"]["threadCreationJournal"]["binding"].clone();
                    }
                    self.submit(host, &scope, "areal/thread/start", params)
                        .await?
                };
            let thread = required(&created["thread"], "id")?.to_owned();
            self.edit(host, source, &id, |current| {
                ensure!(
                    current["binding"]["baseURL"] == row["binding"]["baseURL"]
                        && current["binding"]["threadRequestId"]
                            == row["binding"]["threadRequestId"],
                    "TARGET_CHANGED"
                );
                if let Some(original) = current["binding"]["threadId"].as_str() {
                    ensure!(original == thread, "COMMAND_CONFLICT");
                }
                current["binding"]["threadId"] = json!(thread);
                if let Some(cwd) = created["thread"].get("cwd") {
                    current["binding"]["cwd"] = cwd.clone();
                }
                Ok(())
            })?;
            return Ok(json!({"threadId":thread,"sessionId":id}));
        }
        let scope = self
            .connect(host, source, &row, operation == "reconnect")
            .await?;
        let thread = required(&row["binding"], "threadId")?;
        let observed = self
            .rpc(
                host,
                &scope,
                "thread/read",
                json!({"threadId":thread,"includeTurns":true}),
            )
            .await?;
        ensure!(observed["thread"]["id"] == thread, "TARGET_CHANGED");
        if let Some(cwd) = observed["thread"]["cwd"].as_str()
            && row["binding"]["cwd"] != cwd
        {
            self.edit(host, source, &id, |row| {
                row["binding"]["cwd"] = json!(cwd);
                Ok(())
            })?;
        }
        if matches!(operation, "open" | "reconnect") {
            return Ok(json!({"projects":[]}));
        }
        if operation == "send" {
            ensure!(
                !observed["thread"]["turns"]
                    .as_array()
                    .is_some_and(|turns| turns.iter().any(|turn| turn["status"] == "inProgress")),
                "请等待当前 Cloud 查询完成"
            );
            let text = request["text"].as_str().context("INVALID_PARAMS")?;
            let input =
                super::gateway_owner::rich_message_input_with_command(text, request, false)?;
            let request_id = uuid::Uuid::new_v4().to_string();
            let result = self
                .submit(
                    host,
                    &scope,
                    "areal/turn/start",
                    json!({"requestId":request_id,"threadId":thread,"input":input}),
                )
                .await?;
            ensure!(
                result["turn"]["id"].is_string() || result["queueRevision"].is_u64(),
                "SUBMISSION_UNKNOWN"
            );
            self.edit(host, source, &id, |row| {
                row["updatedAt"] = json!(timestamp());
                if row["title"] == "Cloud" {
                    row["title"] = json!(format!(
                        "Cloud · {}",
                        text.trim().chars().take(60).collect::<String>()
                    ));
                }
                Ok(())
            })?;
            return Ok(result);
        }
        ensure!(operation == "stop", "INVALID_PARAMS");
        self.submit(host,&scope,"turn/interrupt",json!({"requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"turnId":required(request,"turnId")?})).await
    }
}
