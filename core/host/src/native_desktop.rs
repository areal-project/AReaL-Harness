//! 原生控制面的授权来自当前 Unix 连接。浏览器、远端和配对设备均不进入该分发器。
use super::*;
use std::{cell::Cell, path::Path};
use tokio::sync::broadcast;

#[derive(Default)]
pub(super) struct Desktop {
    parents: RefCell<BTreeSet<String>>,
    lifecycle: RefCell<BTreeMap<String, (String, Value)>>,
    overlays: RefCell<Vec<Overlay>>,
    events: RefCell<Option<broadcast::Sender<Value>>>,
    revision: Cell<u64>,
    snapshot: RefCell<Option<Value>>,
}

// 只有成功写入原生连接后才消费事件。通知记账失败不应中断连接。
pub(super) fn delivered(home: &Path, event: &Value) -> Result<()> {
    let notice = &event["params"]["notice"];
    if event["method"] != "host.notice" || notice["kind"] != "recovery" {
        return Ok(());
    }
    let Some(id) = notice["id"].as_str() else {
        return Ok(());
    };
    if id.starts_with("profiles-") {
        storage::write(&home.join("host/profiles-notified.json"), &id)?;
    } else if id.starts_with("inventory-") {
        let path = home.join("host/inventory-recovered.json");
        if let Some(record) = storage::read_optional::<Value>(&path)?
            && id == format!("inventory-{}", record["at"])
        {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

struct Overlay {
    owner: String,
    source: String,
    values: BTreeMap<String, String>,
}
impl Desktop {
    pub(super) fn connect(&self, id: &str) {
        self.parents.borrow_mut().insert(id.into());
    }
    pub(super) fn parent(&self, id: &str) -> bool {
        self.parents.borrow().contains(id)
    }
    pub(super) fn disconnect(&self, id: &str) {
        self.parents.borrow_mut().remove(id);
        self.lifecycle.borrow_mut().remove(id);
        self.overlays.borrow_mut().retain(|v| v.owner != id);
    }
    pub(super) fn credentials(&self, source: &str) -> BTreeMap<String, String> {
        // 同名变量沿用首个仍在线的提供方，断开后才切换到下一位。
        let mut merged = BTreeMap::new();
        for overlay in self
            .overlays
            .borrow()
            .iter()
            .rev()
            .filter(|v| v.source == source)
        {
            merged.extend(overlay.values.clone());
        }
        merged
    }
    fn replace(&self, host: &Host, owner: &str, source: &str, params: &Value) -> Result<Value> {
        ensure!(self.parent(owner), "FORBIDDEN");
        let options = project_inputs::options(host, source)?;
        let allowed = overlay_names(&options)?;
        let values: BTreeMap<String, String> =
            serde_json::from_value(params["credentials"].clone())
                .map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
        ensure!(
            values.iter().all(|(k, v)| allowed.contains(k)
                && !v.is_empty()
                && v.len() <= 65536
                && !v.contains('\0')),
            "INVALID_PARAMS"
        );
        let mut overlays = self.overlays.borrow_mut();
        if values.is_empty() {
            overlays.retain(|v| v.owner != owner);
        } else {
            let next = Overlay {
                owner: owner.into(),
                source: source.into(),
                values,
            };
            if let Some(current) = overlays.iter_mut().find(|v| v.owner == owner) {
                *current = next;
            } else {
                overlays.push(next);
            }
        }
        drop(overlays);
        host.changed();
        Ok(json!({"accepted":true}))
    }
    pub(super) fn watching(&self) -> bool {
        self.events
            .borrow()
            .as_ref()
            .is_some_and(|tx| tx.receiver_count() > 0)
    }
    pub(super) fn publish(&self, method: &str, params: &Value) {
        if let Some(tx) = self.events.borrow().as_ref() {
            let _ = tx.send(json!({"version":1,"method":method,"params":params}));
        }
    }
    pub(super) fn settings(&self, host: &Host, source: &str, library: &Value) -> Value {
        let data = json!({"sourceId":source,"generation":host.identity.generation,
            "networkSettings":library_service::desktop_network_settings(library),
            "hardwareAcceleration":library["settings"]["hardwareAcceleration"].as_bool().unwrap_or(true)});
        let mut snapshot = self.snapshot.borrow_mut();
        if snapshot.as_ref() != Some(&data) {
            self.revision.set(self.revision.get() + 1);
            *snapshot = Some(data.clone());
            let mut event = data.clone();
            event["revision"] = json!(self.revision.get());
            self.publish("host.shellSettings.changed", &event);
        }
        let mut result = data;
        result["revision"] = json!(self.revision.get());
        result
    }
    pub(super) fn subscribe(
        &self,
        host: &Rc<Host>,
        source: &str,
    ) -> Result<(Value, broadcast::Receiver<Value>)> {
        let snapshot = self.settings(host, source, &library_store::read_source(host, source)?);
        let rx = self
            .events
            .borrow_mut()
            .get_or_insert_with(|| broadcast::channel(64).0)
            .subscribe();
        // 等桌面端订阅成功再发，避免启动阶段向空通道发布。
        for (name, key) in [
            ("inventory-recovered.json", "inventory"),
            ("cutover-v2.json", "profiles"),
        ] {
            let Ok(Some(record)) =
                storage::read_optional::<Value>(&host.home.join("host").join(name))
            else {
                continue;
            };
            let (id, body) = if key == "inventory" {
                (
                    format!("inventory-{}", record["at"]),
                    "已自动修复本地状态索引".to_owned(),
                )
            } else {
                // 过渡：到 0.2.0 删。记录 V1 来源，保留未选目录。
                let Some(paths) = record["skippedLegacyProfiles"]
                    .as_array()
                    .filter(|p| !p.is_empty())
                else {
                    continue;
                };
                let Some(job) = record["job"].as_str() else {
                    continue;
                };
                let id = format!("profiles-{job}");
                if storage::read::<String>(&host.home.join("host/profiles-notified.json"))
                    .ok()
                    .as_ref()
                    == Some(&id)
                {
                    continue;
                }
                (
                    id,
                    format!(
                        "已自动载入主工作区，另有 {} 份历史目录保留原位未删除",
                        paths.len()
                    ),
                )
            };
            self.publish("host.notice",&json!({"generation":host.identity.generation,"notice":{"id":id,"projectId":source,"kind":"recovery","body":body}}));
        }
        for (project, slot) in host.slots.borrow().iter() {
            if slot.state == "ready" {
                host.schedules
                    .connections
                    .frontend_watch_notices(host, project);
            }
        }
        Ok((snapshot, rx))
    }
}

fn overlay_names(options: &Value) -> Result<BTreeSet<String>> {
    Ok(workbench_route::environment_credential_names(options)?
        .into_iter()
        .filter(|k| launch::credential_name(k))
        .collect())
}

pub(super) fn source(host: &Host) -> Result<String> {
    host.gateway.workbench.native_source(host)
}

pub(super) async fn request(
    host: &Rc<Host>,
    parent: &str,
    method: &str,
    mut p: Value,
    stream: &mut Option<broadcast::Receiver<Value>>,
) -> Result<Value> {
    let wb = &host.gateway.workbench;
    ensure!(wb.desktop.parent(parent), "FORBIDDEN");
    host.generation(p["expectedGeneration"].as_str().context("INVALID_PARAMS")?)?;
    host.admission()?;
    let params = p.as_object_mut().context("INVALID_PARAMS")?;
    params.remove("expectedGeneration");
    ensure!(
        !params.contains_key("sourceId") && !params.contains_key("profile"),
        "FORBIDDEN"
    );
    let source = if matches!(
        method,
        "web.ticket" | "terminals.settle" | "web.nativeRevoke"
    ) {
        String::new()
    } else {
        source(host)?
    };
    match method {
        "host.shellSettings.read" => {
            ensure!(params.is_empty(), "INVALID_PARAMS");
            let (snapshot, rx) = wb.desktop.subscribe(host, &source)?;
            *stream = Some(rx);
            return Ok(snapshot);
        }
        "host.sessionEnv.names" => {
            ensure!(params.is_empty(), "INVALID_PARAMS");
            return match overlay_names(&project_inputs::options(host, &source)?) {
                Ok(names) => Ok(json!({"names":names})),
                Err(error)
                    if error
                        .downcast_ref::<areal_config::ConfigError>()
                        .is_some_and(|e| e.kind != areal_config::ConfigErrorKind::Io) =>
                {
                    Ok(json!({"names":[],"configurationError":true}))
                }
                Err(error) => Err(error),
            };
        }
        "host.sessionEnv.replace" => {
            ensure!(params.len() == 1, "INVALID_PARAMS");
            return wb.desktop.replace(host, parent, &source, &p);
        }
        "web.nativeRevoke" => {
            host.loopback.revoke_native(parent);
            wb.windows.revoke(host, parent);
            return Ok(json!({"revoked":true}));
        }
        "web.ticket" | "terminals.settle" | "providers.revealKey" | "lifecycle.read" => {
            ensure!(
                params.remove("ownerNonce") == Some(json!(parent)),
                "FORBIDDEN"
            );
        }
        "web.mintSurfaceBootstrap"
        | "web.redeemSurfaceBootstrap"
        | "web.revokeSurfaceBootstrap" => {
            return host.loopback.native_surface(host, parent, method, p);
        }
        _ => {}
    }
    if matches!(method, "web.ticket" | "terminals.settle") {
        let project = params
            .remove("projectId")
            .and_then(|id| id.as_str().map(str::to_owned));
        if method == "terminals.settle" {
            let key = window_terminals::Key::new(
                p["clientInstanceId"].as_str().context("INVALID_PARAMS")?,
                p["windowEpoch"].as_u64().context("INVALID_PARAMS")?,
            )?;
            wb.windows.check_parent(key, parent, project.as_deref())?;
            return wb.windows.settle(host, key).await;
        }
        p["expectedGeneration"] = json!(host.identity.generation);
        let input: areal_protocol::host::LocalWebTicketParams = serde_json::from_value(p)?;
        let key = match (
            &input.client_instance_id,
            input.window_epoch,
            project.as_deref(),
        ) {
            (Some(id), Some(epoch), Some(project)) => {
                ensure!(host.slots.borrow().contains_key(project), "FORBIDDEN");
                Some(window_terminals::Key::new(id, epoch)?)
            }
            (None, None, None) => None,
            _ => anyhow::bail!("INVALID_PARAMS"),
        };
        if let Some(key) = key {
            wb.windows.check_reservation(
                key,
                parent,
                project.as_deref().context("INVALID_PARAMS")?,
            )?;
        }
        let result = host.loopback.desktop_ticket(parent, input)?;
        if let Some(key) = key {
            wb.windows
                .reserve(key, parent, project.context("INVALID_PARAMS")?);
        }
        host.retain_for_gui()?;
        return Ok(serde_json::to_value(result)?);
    }
    if method == "providers.revealKey" {
        p["expectedGeneration"] = json!(host.identity.generation);
        return provider_config::reveal_native(host, &source, serde_json::from_value(p)?).await;
    }
    if method == "lifecycle.read" {
        let op = p["operation"].as_str().context("INVALID_PARAMS")?;
        if op == "snapshot" {
            p["ownerNonce"] = json!(parent);
            let snapshot = workbench_lifecycle::read_request(host, &source, "snapshot", &p).await?;
            wb.desktop.lifecycle.borrow_mut().insert(
                parent.into(),
                (source, snapshot["desktopGeneration"].clone()),
            );
            return Ok(snapshot);
        }
        ensure!(
            matches!(op, "read" | "reconcile")
                && wb
                    .desktop
                    .lifecycle
                    .borrow()
                    .get(parent)
                    .is_some_and(|(s, g)| s == &source && g == &p["desktopGeneration"]),
            "FORBIDDEN"
        );
        return workbench_lifecycle::read_request(host, &source, op, &p).await;
    }
    gateway(host, parent, method, p).await
}

// 归档路径只接收自原生入口。固定 Core 操作和原请求身份，不透传扩展字段。
fn archive_request(mut params: Value, generation: &str) -> Result<Value> {
    params["expectedGeneration"] = json!(generation);
    let input: areal_protocol::host::NativePluginsImportArchiveParams =
        serde_json::from_value(params).context("INVALID_PARAMS")?;
    let id = uuid::Uuid::parse_str(&input.command_id).context("INVALID_PARAMS")?;
    ensure!(
        input
            .operation
            .as_deref()
            .is_none_or(|op| op == "pluginArchiveImport")
            && input
                .additional_properties
                .get("requestId")
                .is_none_or(|v| v == &input.command_id)
            && !input.project_id.is_empty()
            && Path::new(&input.path).is_absolute()
            && !input.path.contains('\0'),
        "INVALID_PARAMS"
    );
    Ok(json!({
        "commandId": id, "projectId": input.project_id,
        "path": input.path, "expectedRevision": input.expected_revision,
    }))
}

pub(super) fn translated_operation(method: &str) -> Option<&str> {
    match method {
        "resources.status" => Some("status"),
        "plugins.importArchive" => Some("pluginArchiveImport"),
        _ => method.strip_prefix("side.").filter(|op| {
            matches!(
                *op,
                "start"
                    | "create"
                    | "send"
                    | "close"
                    | "list"
                    | "context"
                    | "recover"
                    | "openOwned"
                    | "closeOwned"
            )
        }),
    }
}

pub(super) async fn gateway(
    host: &Rc<Host>,
    connection: &str,
    method: &str,
    p: Value,
) -> Result<Value> {
    gateway_with_watch(host, connection, method, p, None).await
}

pub(super) async fn gateway_with_watch(
    host: &Rc<Host>,
    connection: &str,
    method: &str,
    mut p: Value,
    watch: Option<&mut super::session_commands::CreateWatch>,
) -> Result<Value> {
    let source = source(host)?;
    let wb = &host.gateway.workbench;
    ensure!(p.is_object() && p.get("sourceId").is_none(), "FORBIDDEN");
    if method == "workspace.resolve" {
        // 两个入口都已核验并剥离代际，在转换别名前按同一线协议拒绝多余字段。
        p["expectedGeneration"] = json!(host.identity.generation);
        let input: areal_protocol::host::NativeWorkspaceResolveParams =
            serde_json::from_value(p).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
        ensure!(
            !input.project_id.is_empty() && input.thread_id.as_ref().is_none_or(|s| !s.is_empty()),
            "INVALID_PARAMS"
        );
        let alias = workbench_route::backend_project_alias(host, &source, &input.project_id)?;
        let mut request = json!({"projectId":alias});
        if let Some(thread) = input.thread_id {
            request["threadId"] = json!(thread);
        }
        let scope =
            session_commands::resolve_project_scope(host, &source, &request, true, false).await?;
        let mut result = json!({"root":scope.workspace,"projectId":input.project_id,"executionProjectId":scope.canonical_id,"generation":host.identity.generation});
        if input.canonical == Some(true) {
            ensure!(scope.canonical_id == input.project_id, "FORBIDDEN");
            let library = library_store::read_source(host, &source)?;
            let item = &library["projects"][&alias];
            result["hidden"] = json!(item["hidden"] == true);
            if let Some(title) = item["title"]
                .as_str()
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    scope
                        .workspace
                        .file_name()?
                        .to_str()
                        .filter(|v| !v.is_empty())
                })
            {
                result["projectName"] = json!(title);
            }
        } else {
            ensure!(
                tokio::fs::metadata(&scope.workspace).await?.is_dir(),
                "RESOURCE_UNAVAILABLE"
            );
        }
        return Ok(result);
    }
    if method == "plugins.importArchive" {
        p = archive_request(p, &host.identity.generation)?;
    }
    let command = p.as_object_mut().unwrap().remove("commandId");
    if method == "native.receipt" {
        let id = command
            .as_ref()
            .and_then(Value::as_str)
            .context("INVALID_PARAMS")?;
        let mut receipt = workbench_route::backend_receipt(host, "local-desktop", id)
            .await?
            .unwrap_or(Value::Null);
        if let Some(obj) = receipt.as_object_mut() {
            obj.remove("semanticDigest");
        }
        return Ok(receipt);
    }
    if matches!(
        method,
        "plugins.read" | "plugins.command" | "analytics.read"
    ) {
        let mut local = gateway_owner::LocalSession::new(host.clone(), connection.into())?;
        let mut raw = json!({"id":"native","method":method,"params":p});
        if let Some(id) = command {
            raw["commandId"] = id;
        }
        return Box::pin(local.request(&raw)).await;
    }
    let target = p["projectId"].as_str().map(str::to_owned);
    for key in ["projectId", "logicalProjectId", "executionProjectId"] {
        if let Some(id) = p[key].as_str() {
            p[key] = json!(workbench_route::backend_project_alias(host, &source, id)?);
        }
    }
    let operation = translated_operation(method);
    if let Some(op) = operation {
        p["operation"] = json!(op);
    }
    if method.starts_with("side.") {
        let op = operation.context("INVALID_PARAMS")?;
        if matches!(op, "start" | "create" | "send" | "close" | "recover") {
            wire::request_id(p["requestId"].as_str().context("INVALID_PARAMS")?)?;
        }
        return wb
            .side_owners
            .command(host, &source, connection, &p, watch)
            .await;
    }
    if matches!(
        method,
        "providers.read"
            | "providers.command"
            | "feedback.read"
            | "feedback.command"
            | "library.command"
            | "manage.read"
            | "manage.command"
            | "trajectory.read"
            | "trajectory.command"
    ) {
        // 控制连接本身不是窗口，进程必须经已绑定窗口的专用网关。
        ensure!(
            !p["operation"]
                .as_str()
                .is_some_and(|s| s.starts_with("process")),
            "FORBIDDEN"
        );
        p["sourceId"] = json!(source);
        let mut raw = json!({"method":method,"params":p});
        if method.ends_with(".read") {
            return workbench_route::backend_read_with_scope(
                host,
                "local-desktop",
                &raw,
                true,
                connection,
            )
            .await;
        }
        raw["commandId"] = command.context("INVALID_PARAMS")?;
        return workbench_route::backend_command_for(host, "local-desktop", &raw, connection).await;
    }
    let write = match method {
        "workspace.command" => {
            matches!(
                p["operation"].as_str(),
                Some("save" | "gitStage" | "gitUnstage" | "gitCommit" | "gitPush")
            ) || p["operation"].as_str().is_some_and(|s| {
                s.starts_with("worktree")
                    && !matches!(s, "worktreeList" | "worktreeOptions" | "worktreeRead")
            })
        }
        "resources.command" => !matches!(
            p["operation"].as_str(),
            Some("inspect" | "status" | "builtinSkill" | "hooks" | "skills" | "skillRead")
        ),
        "worktree.project.add" | "resources.prepareCreator" | "plugins.importArchive" => true,
        "projectless.command" => p["operation"] != "catalog",
        _ => false,
    };
    let scope = format!("workbench-{}", storage::digest(b"local-desktop"));
    let digest = storage::digest(&serde_json::to_vec(&json!([method, source, target, p]))?);
    let id = if write {
        let id = command
            .as_ref()
            .and_then(Value::as_str)
            .context("INVALID_PARAMS")?;
        wire::request_id(id)?;
        let pending = workbench_route::workbench_outcome(id, method, &digest, None);
        if let Some(mut original) = host
            .journal
            .native_admit_workbench(&scope, id, method, pending)
            .await?
        {
            ensure!(original["semanticDigest"] == digest, "COMMAND_CONFLICT");
            if let Some(code) = original["settledFailure"].as_str() {
                anyhow::bail!("{code}");
            }
            if let Some(error) = original.get("error") {
                return Err(workbench_route::backend_rejection(&original, error));
            }
            original.as_object_mut().unwrap().remove("semanticDigest");
            return Ok(original);
        }
        Some(id)
    } else {
        None
    };
    let outcome: Result<Value> = async { Ok(match method {
        "plugins.importArchive" => {
            let result = wb.manage_service.command_rpc(host, &source, id.context("INVALID_PARAMS")?, p).await?;
            serde_json::from_value::<areal_plugins::PluginDetail>(result.clone()).context("INVALID_RESPONSE")?;
            result
        }
        "workspace.command" => wb.workspace_ops.execute(host, &source, &p).await?,
        "resources.command" | "resources.status" => wb.resources.command(host, &source, &p).await?,
        "resources.prepareCreator" => wb.resources.prepare_creator(host, &source, &p).await?,
        "projectless.command" => wb.projectless.command(host, &source, &p).await?,
        "projectless.summary" => {
            let library = library_store::read_source(host, &source)?;
            json!({"directoryConfigured":library["settings"]["projectlessDirectory"].is_string()})
        }
        "worktree.project.add" => {
            let result = worktree_catalog::add_project(host, &source, p).await?;
            let alias = result["projectId"].as_str().context("INVALID_RESPONSE")?;
            let project = workbench_route::backend_project_id(host, &source, alias)?;
            json!({"projectId":project})
        }
        "cloud.settings" => wb.cloud.settings(host, &source, &p).await?,
        "cloud.session" => Box::pin(wb.cloud.sessions.command(host, &source, &p)).await?,
        "remote.control" => wb.remote_commands.command(host, &source, &p).await?,
        "workbench.utility" => workbench_utility::execute(host, &source, p).await?,
        _ => anyhow::bail!("INVALID_PARAMS"),
    }) }.await;
    if let Some(id) = id {
        let result = match outcome {
            Ok(value) => value,
            Err(error) => {
                let rejected = if method == "plugins.importArchive"
                    && let Some(reason) = manage_service::rejection(&error)
                {
                    workbench_route::rejected_outcome(id, method, &source, &digest, reason)
                } else {
                    let code = error.to_string();
                    if !gateway_owner::settled_failure(&code) {
                        return Err(error);
                    }
                    workbench_route::settled_rejection(id, method, &source, &digest, &code)
                };
                host.journal
                    .native_settle_workbench(&scope, id, method, &digest, rejected)
                    .await?;
                return Err(error);
            }
        };
        let receipt = workbench_route::workbench_outcome(id, method, &digest, Some(result));
        let mut settled = host
            .journal
            .native_settle_workbench(&scope, id, method, &digest, receipt)
            .await?;
        settled.as_object_mut().unwrap().remove("semanticDigest");
        return Ok(settled);
    }
    outcome
}

#[test]
fn archive_request_binds_one_identity_and_drops_untrusted_routing_fields() {
    let id = uuid::Uuid::new_v4();
    let minimal =
        json!({"commandId":id, "projectId":"project", "path":"/plugin.zip", "expectedRevision":0});
    let mut desktop = minimal.clone();
    desktop["operation"] = json!("pluginArchiveImport");
    desktop["requestId"] = json!(id);
    desktop["threadId"] = json!("other");
    assert_eq!(archive_request(desktop.clone(), "g").unwrap(), minimal);
    for (key, value) in [
        ("requestId", json!(uuid::Uuid::new_v4())),
        ("operation", json!("archive")),
        ("path", json!("relative.zip")),
        ("expectedRevision", json!(-1)),
        ("commandId", json!("bad")),
    ] {
        let mut invalid = desktop.clone();
        invalid[key] = value;
        assert!(archive_request(invalid, "g").is_err(), "{key}");
    }
}
