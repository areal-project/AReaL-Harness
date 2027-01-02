use super::*;
use areal_runtime_protocol as rt;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AdditionalPermissions {
    #[serde(default)]
    read_roots: Vec<String>,
    #[serde(default)]
    write_roots: Vec<String>,
    #[serde(default)]
    network: bool,
    justification: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdditionalReadPermissions {
    #[serde(default)]
    read_roots: Vec<String>,
    justification: String,
}

pub(crate) struct RequestedScope {
    permissions: rt::PermissionRequest,
    origins: RootOrigins,
}

type InputRoot = (&'static str, usize);

struct RootOrigins {
    input_names: BTreeMap<InputRoot, String>,
    reads: Vec<Option<InputRoot>>,
    writes: Vec<Option<InputRoot>>,
}

impl RequestedScope {
    fn new(
        mut permissions: rt::PermissionRequest,
        requested: &mut AdditionalPermissions,
        read_only: bool,
        input_names: BTreeMap<InputRoot, String>,
    ) -> Self {
        if let Some(reads) = permissions.read_roots.as_mut() {
            reads.extend(
                requested
                    .read_roots
                    .iter()
                    .chain(&requested.write_roots)
                    .cloned(),
            );
            reads.sort();
            reads.dedup();
        }
        if read_only {
            permissions.write_roots = Some(Vec::new());
            permissions.network = rt::NetworkRequest::Deny;
        } else if let Some(writes) = permissions.write_roots.as_mut() {
            writes.extend(requested.write_roots.iter().cloned());
            writes.sort();
            writes.dedup();
        }
        // 写根也会并入读根；在修改申请顺序之前记录来源，同名根优先指向相应字段的首个输入。
        let write = |root: &String| {
            requested
                .write_roots
                .iter()
                .position(|r| r == root)
                .map(|i| ("writeRoots", i))
        };
        let origins = RootOrigins {
            input_names,
            reads: permissions
                .read_roots
                .iter()
                .flatten()
                .map(|root| {
                    requested
                        .read_roots
                        .iter()
                        .position(|r| r == root)
                        .map(|i| ("readRoots", i))
                        .or_else(|| write(root))
                })
                .collect(),
            writes: permissions
                .write_roots
                .iter()
                .flatten()
                .map(write)
                .collect(),
        };
        requested
            .read_roots
            .extend(requested.write_roots.iter().cloned());
        requested.read_roots.sort();
        requested.read_roots.dedup();
        requested.write_roots.sort();
        requested.write_roots.dedup();
        Self {
            permissions,
            origins,
        }
    }
}

impl RootOrigins {
    fn explain(&self, mut error: rt::Error) -> rt::Error {
        let Some(details) = error.details.as_mut() else {
            return error;
        };
        let field = details["permissionRoot"]["field"]
            .as_str()
            .or_else(|| details["rootField"].as_str());
        let (field, origins) = match field {
            Some("readRoots") => ("readRoots", &self.reads),
            Some("writeRoots") => ("writeRoots", &self.writes),
            _ => return error,
        };
        let index = details["permissionRoot"]["index"]
            .as_u64()
            .or_else(|| details["rootIndex"].as_u64());
        match index
            .and_then(|n| usize::try_from(n).ok())
            .and_then(|i| origins.get(i))
        {
            Some(Some((field, index))) => {
                error.message = format!("permissionRequest.{field}[{index}]: {}", error.message);
                details["permissionRoot"] =
                    json!({"source":"permissionRequest","field":field,"index":index});
                details["source"] = json!("permissionRequest");
                details["rootField"] = json!(field);
                details["rootIndex"] = json!(index);
                if let Some(name) = self.input_names.get(&(*field, *index)) {
                    details["input"] = json!(name);
                }
            }
            Some(None) => {
                error.message = format!("inherited {field} directory: {}", error.message);
                details["permissionRoot"] = json!({"source":"inherited","field":field});
                details["source"] = json!("effectiveScope");
            }
            None => details["permissionRoot"] = json!({"source":"unknown"}),
        }
        error
    }
}

pub(crate) fn read_permission_tool(tool: &str) -> bool {
    matches!(
        tool,
        "read_file" | "search_files" | "image_read" | "fs_read" | "fs_stat" | "fs_list"
    )
}

pub(crate) fn additional_schema(tool: &str) -> Value {
    let mut schema = json!({"type":"object","properties":{
        "readRoots":{"type":"array","maxItems":16,"items":{"type":"string","minLength":1,"maxLength":4096}},
        "writeRoots":{"type":"array","maxItems":16,"items":{"type":"string","minLength":1,"maxLength":4096}},
        "network":{"type":"boolean"},"justification":{"type":"string","minLength":1,"maxLength":2048}},
        "required":["justification"],"additionalProperties":false});
    if read_permission_tool(tool) {
        let properties = schema["properties"].as_object_mut().unwrap();
        properties.remove("writeRoots");
        properties.remove("network");
    }
    schema
}

fn invalid(error: impl std::fmt::Display) -> rt::Error {
    rt::Error::new(rt::ErrorCode::InvalidArgument, error.to_string())
}
fn unknown(error: impl std::fmt::Display) -> rt::Error {
    rt::Error::new(rt::ErrorCode::Unavailable, error.to_string())
}

fn command_scope_is_idle(result: &Value) -> bool {
    result["state"] == "exited"
        && result["cleanupConfirmed"] == true
        && result["cleanupError"].is_null()
        && (result["exitCode"].is_i64() ^ result["signal"].is_string())
}

impl Engine {
    pub(crate) async fn permission_journal(
        &self,
        cell: &Cell,
        call_id: &str,
        change: impl FnOnce(&mut areal_protocol::ToolExecution),
    ) -> rt::Result<()> {
        let mut state = cell.state.lock().await;
        let mut candidate = state.tool_progress_candidate();
        let execution = candidate
            .turns
            .last_mut()
            .and_then(|turn| {
                turn.items.iter_mut().find_map(|item| match item {
                    Item::DynamicToolCall {
                        call_id: id,
                        execution,
                        ..
                    } if id == call_id => Some(execution),
                    _ => None,
                })
            })
            .ok_or_else(|| invalid("permission journal call missing"))?;
        change(execution);
        self.persist(&candidate).await.map_err(unknown)?;
        state.thread = candidate;
        Ok(())
    }

    async fn permission_scope(
        &self,
        cell: &Cell,
        call_id: Option<&str>,
        kind: &str,
        parent: String,
        permissions: rt::PermissionRequest,
        limits: rt::LimitRequest,
    ) -> rt::Result<String> {
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| unknown("Runtime unavailable"))?;
        let operation = runtime.client.operation_id();
        if let Some(call_id) = call_id {
            self.permission_journal(cell, call_id, |execution| execution.permission_scopes.push(
                json!({"kind":kind,"operationId":operation,"parentScopeId":parent,"permissions":permissions})
            )).await?;
        }
        let owner = {
            let state = cell.state.lock().await;
            format!("{}/{}", cell.id, state.active.as_ref().unwrap().id)
        };
        let result = runtime
            .client
            .create_owned_scope(
                rt::ScopeSource::Turn,
                rt::CreateScope {
                    operation_id: operation.clone(),
                    parent_scope_id: parent,
                    owner: rt::Owner {
                        task_id: owner,
                        plugin_instance_id: None,
                    },
                    permissions,
                    limits,
                },
            )
            .await;
        match result {
            Ok(scope) => {
                if kind == "authority" {
                    cell.state.lock().await.active.as_mut().unwrap().scope =
                        Some(scope.scope_id.clone());
                }
                if let Some(call_id) = call_id {
                    self.permission_journal(cell, call_id, |execution| {
                        if let Some(record) = execution
                            .permission_scopes
                            .iter_mut()
                            .find(|r| r["operationId"] == operation)
                        {
                            record["scopeId"] = json!(scope.scope_id);
                        }
                        if kind != "authority" {
                            execution.scope_id = scope.scope_id.clone();
                        }
                    })
                    .await?;
                }
                Ok(scope.scope_id)
            }
            Err(error) => {
                if matches!(
                    error.code,
                    rt::ErrorCode::Unavailable
                        | rt::ErrorCode::CleanupFailed
                        | rt::ErrorCode::StaleHandle
                ) {
                    cell.state.lock().await.poisoned = true;
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn ensure_turn_scope(
        &self,
        cell: &Cell,
        call_id: Option<&str>,
    ) -> rt::Result<String> {
        let _guard = cell.resource_gate.lock().await;
        let (base, authority) = {
            let state = cell.state.lock().await;
            let active = state.active.as_ref().unwrap();
            (active.base_scope.clone(), active.scope.clone())
        };
        if let Some(base) = base {
            if let Some(call_id) = call_id {
                self.permission_journal(cell, call_id, |execution| {
                    execution.scope_id = base.clone()
                })
                .await?;
            }
            return Ok(base);
        }
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| unknown("Runtime unavailable"))?;
        let authority = match authority {
            Some(scope) => scope,
            None => {
                let parent = self.runtime_task_parent(cell).await?;
                let info: rt::ScopeInfo = runtime
                    .client
                    .call("scope.get", json!({"scopeId":parent}))
                    .await?;
                let mut permissions = rt::PermissionRequest::default();
                let hard_restricted = {
                    let state = cell.state.lock().await;
                    state.thread.is_read_only_side()
                        || state.thread.parent_thread_id.is_some()
                        || cell.research
                        || state
                            .thread
                            .turns
                            .last()
                            .and_then(|t| t.configuration.as_ref())
                            .is_some_and(|c| c.read_only)
                };
                if hard_restricted {
                    permissions = self.active_permissions(cell).await.map_err(invalid)?;
                }
                self.permission_scope(
                    cell,
                    call_id,
                    "authority",
                    parent,
                    permissions,
                    rt::LimitRequest {
                        // 单进程期限从实际启动排队计时，模型等待不能预扣尚未执行的额度。
                        wall_time_ms: Some(info.limits.wall_time_ms),
                        ..Default::default()
                    },
                )
                .await?
            }
        };
        let permissions = self.active_permissions(cell).await.map_err(invalid)?;
        let scope = self
            .permission_scope(
                cell,
                call_id,
                "base",
                authority,
                permissions,
                Default::default(),
            )
            .await?;
        cell.state.lock().await.active.as_mut().unwrap().base_scope = Some(scope.clone());
        Ok(scope)
    }

    pub(crate) async fn requested_permissions(
        &self,
        cell: &Cell,
        tool: &str,
        arguments: &mut Value,
    ) -> rt::Result<Option<RequestedScope>> {
        let Some(value) = arguments.get("permissionRequest") else {
            return Ok(None);
        };
        let read_only = read_permission_tool(tool);
        let mut requested = if read_only {
            let read: AdditionalReadPermissions =
                serde_json::from_value(value.clone()).map_err(invalid)?;
            AdditionalPermissions {
                read_roots: read.read_roots,
                write_roots: Vec::new(),
                network: false,
                justification: read.justification,
            }
        } else if tool == "run_command" {
            serde_json::from_value(value.clone()).map_err(invalid)?
        } else {
            return Err(invalid("permissionRequest is unsupported by this tool"));
        };
        if requested.read_roots.len() > 16
            || requested.write_roots.len() > 16
            || requested.justification.trim().is_empty()
            || requested.justification.len() > 2048
        {
            return Err(invalid("permissionRequest exceeds bounds"));
        }
        let (authority, preset) = {
            let state = cell.state.lock().await;
            let configuration = state
                .thread
                .turns
                .last()
                .and_then(|turn| turn.configuration.as_ref());
            if state.thread.is_read_only_side()
                || cell.research
                || configuration.is_some_and(|c| c.read_only)
            {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "hard restrictions forbid additional permissions",
                ));
            }
            (
                state
                    .active
                    .as_ref()
                    .and_then(|active| active.scope.clone()),
                configuration.and_then(|c| c.options.permission_preset),
            )
        };
        if preset.is_none() {
            return Err(invalid(
                "permissionRequest requires an explicit permission preset",
            ));
        }
        let authority = authority.ok_or_else(|| unknown("Turn authority unavailable"))?;
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| unknown("Runtime unavailable"))?;
        let mut input_names = BTreeMap::new();
        for (field, roots) in [
            ("readRoots", &mut requested.read_roots),
            ("writeRoots", &mut requested.write_roots),
        ] {
            for (index, root) in roots.iter_mut().enumerate() {
                let invalid_root =
                    |reason: &str| invalid(format!("permissionRequest.{field}[{index}]: {reason}"));
                if root.is_empty() || root.len() > 4096 || root.contains('\0') {
                    return Err(invalid_root("invalid requested root"));
                }
                // 仅存调用方给出的末级名称，不把解析后的宿主路径带入错误。
                let name = root
                    .trim_end_matches('/')
                    .rsplit('/')
                    .next()
                    .unwrap_or_default();
                input_names.insert(
                    (field, index),
                    name.chars().flat_map(char::escape_debug).take(96).collect(),
                );
                *root = crate::tools::resource_uri(root, runtime)
                    .map_err(|error| invalid_root(&error.to_string()))?;
                if root == "workspace://host" {
                    return Err(invalid_root(
                        "a permission request must name a bounded root",
                    ));
                }
            }
        }
        let mut permissions = self.active_permissions(cell).await.map_err(invalid)?;
        if requested.network {
            let parent: rt::ScopeInfo = runtime
                .client
                .call("scope.get", json!({"scopeId":authority}))
                .await?;
            if parent.network == rt::NetworkRequest::Deny {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "requested network exceeds the deployment or parent ceiling",
                ));
            }
            permissions.network = rt::NetworkRequest::Inherit;
        }
        let scope = RequestedScope::new(permissions, &mut requested, read_only, input_names);
        let check: rt::ScopeCheck = runtime
            .client
            .call(
                "scope.check",
                json!({"parentScopeId":authority,"permissions":scope.permissions}),
            )
            .await
            .map_err(|error| scope.origins.explain(error))?;
        if !check.available {
            return Err(rt::Error::new(
                rt::ErrorCode::Unsupported,
                "requested restricted scope is unavailable",
            ));
        }
        arguments["permissionRequest"] = if read_only {
            serde_json::to_value(AdditionalReadPermissions {
                read_roots: requested.read_roots,
                justification: requested.justification,
            })
            .map_err(invalid)?
        } else {
            serde_json::to_value(requested).map_err(invalid)?
        };
        Ok(Some(scope))
    }

    pub(crate) async fn navigation_scope(
        &self,
        cell: &Cell,
        call_id: &str,
        parent: &str,
    ) -> rt::Result<String> {
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| unknown("Runtime unavailable"))?;
        if runtime.client.info().capabilities["restrictedScopeIsolation"] != true {
            // 未提供受限 scope 的部署保留原执行契约，不把逻辑标签当成 OS 隔离。
            // 一旦已尝试创建受限 scope，失败必须原样返回，不能回退到更宽权限。
            self.permission_journal(cell, call_id, |execution| {
                execution.permission_scopes.push(json!({
                    "kind":"navigationInherited","scopeId":parent,
                    "reason":"restrictedScopeIsolationUnavailable"
                }));
            })
            .await?;
            return Ok(parent.into());
        }
        // 只有可信原生导航入口使用这个收窄作用域；同名外部工具不能继承此分类。
        // 按父作用域复用，避免每次读取消耗一个 Runtime scope 名额。
        let _guard = cell.resource_gate.lock().await;
        let existing = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .navigation_scopes
            .get(parent)
            .cloned();
        if let Some(scope) = existing {
            self.permission_journal(cell, call_id, |execution| {
                execution.scope_id = scope.clone();
                execution.permission_scopes.push(json!({
                    "kind":"navigationReadOnly","parentScopeId":parent,"scopeId":scope,"reused":true
                }));
            })
            .await?;
            return Ok(scope);
        }
        let scope = self
            .permission_scope(
                cell,
                Some(call_id),
                "navigationReadOnly",
                parent.into(),
                rt::PermissionRequest {
                    read_roots: None,
                    write_roots: Some(Vec::new()),
                    network: rt::NetworkRequest::Deny,
                },
                rt::LimitRequest::default(),
            )
            .await?;
        cell.state
            .lock()
            .await
            .active
            .as_mut()
            .unwrap()
            .navigation_scopes
            .insert(parent.into(), scope.clone());
        // 子作用域继承原读取边界和累计预算，由原 Turn 的父作用域统一取消、结算。
        Ok(scope)
    }

    pub(crate) async fn checkout_command_scope(
        &self,
        cell: &Cell,
        call_id: &str,
        parent: &str,
    ) -> rt::Result<String> {
        let reusable = {
            let mut state = cell.state.lock().await;
            state
                .active
                .as_mut()
                .unwrap()
                .handles
                .idle_command_scopes
                .get_mut(parent)
                .and_then(Vec::pop)
        };
        if let Some(scope) = reusable {
            self.permission_journal(cell, call_id, |execution| {
                execution.scope_id = scope.clone();
                execution.permission_scopes.push(
                    json!({"kind":"command","scopeId":scope,"parentScopeId":parent,"reused":true}),
                );
            })
            .await?;
            return Ok(scope);
        }
        // 命令创建应答到达前还没有 processId；只撤销这次启动独占的权限域。
        self.permission_scope(
            cell,
            Some(call_id),
            "command",
            parent.to_owned(),
            Default::default(),
            Default::default(),
        )
        .await
    }

    pub(crate) async fn return_command_scope(
        &self,
        cell: &Cell,
        parent: &str,
        scope: &str,
        result: &Value,
    ) {
        let Some(id) = result["processId"].as_str() else {
            return;
        };
        let mut state = cell.state.lock().await;
        let handles = &mut state.active.as_mut().unwrap().handles;
        if command_scope_is_idle(result) {
            handles
                .idle_command_scopes
                .entry(parent.to_owned())
                .or_default()
                .push(scope.to_owned());
        } else {
            handles
                .running_command_scopes
                .insert(id.to_owned(), (parent.to_owned(), scope.to_owned()));
        }
    }

    pub(crate) async fn collect_command_scope(&self, cell: &Cell, result: &Value) {
        if !command_scope_is_idle(result) {
            return;
        }
        let Some(id) = result["processId"].as_str() else {
            return;
        };
        let mut state = cell.state.lock().await;
        let handles = &mut state.active.as_mut().unwrap().handles;
        if let Some((parent, scope)) = handles.running_command_scopes.remove(id) {
            handles
                .idle_command_scopes
                .entry(parent)
                .or_default()
                .push(scope);
        }
    }

    pub(crate) async fn approved_operation_scope(
        &self,
        cell: &Cell,
        call_id: &str,
        request: RequestedScope,
    ) -> rt::Result<String> {
        let authority = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .and_then(|active| active.scope.clone())
            .ok_or_else(|| unknown("Turn authority unavailable"))?;
        self.permission_scope(
            cell,
            Some(call_id),
            "operation",
            authority,
            request.permissions,
            Default::default(),
        )
        .await
        .map_err(|error| request.origins.explain(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_root_errors_refer_to_original_inputs_or_inherited_roots() {
        let root = |name: &str| format!("workspace://repo/private-{name}");
        let inherited = rt::PermissionRequest {
            read_roots: Some(vec![root("a")]),
            write_roots: Some(vec![root("a")]),
            ..Default::default()
        };
        let mut requested = AdditionalPermissions {
            read_roots: vec![root("z"), root("r"), root("r")],
            write_roots: vec![root("z"), root("b")],
            network: false,
            justification: "Inspect selected directories".into(),
        };
        let scope = RequestedScope::new(inherited, &mut requested, false, BTreeMap::new());
        assert_eq!(
            scope.permissions.read_roots.unwrap(),
            ["a", "b", "r", "z"].map(root)
        );
        assert_eq!(
            scope.permissions.write_roots.unwrap(),
            ["a", "b", "z"].map(root)
        );
        for (field, index, label, expected) in [
            (
                "readRoots",
                0,
                "inherited readRoots directory",
                json!({"field":"readRoots","source":"inherited"}),
            ),
            (
                "readRoots",
                1,
                "permissionRequest.writeRoots[1]",
                json!({"field":"writeRoots","index":1,"source":"permissionRequest"}),
            ),
            (
                "readRoots",
                2,
                "permissionRequest.readRoots[1]",
                json!({"field":"readRoots","index":1,"source":"permissionRequest"}),
            ),
            (
                "readRoots",
                3,
                "permissionRequest.readRoots[0]",
                json!({"field":"readRoots","index":0,"source":"permissionRequest"}),
            ),
            (
                "writeRoots",
                2,
                "permissionRequest.writeRoots[0]",
                json!({"field":"writeRoots","index":0,"source":"permissionRequest"}),
            ),
        ] {
            let error = scope.origins.explain(rt::Error {
                code: rt::ErrorCode::NotFound,
                message: "use an existing parent directory".into(),
                details: Some(json!({"permissionRoot":{"field":field,"index":index}})),
            });
            assert_eq!(error.code, rt::ErrorCode::NotFound);
            if expected["source"] == "inherited" {
                assert_eq!(error.details.as_ref().unwrap()["source"], "effectiveScope");
            }
            assert_eq!(
                error.message,
                format!("{label}: use an existing parent directory")
            );
            assert_eq!(error.details.as_ref().unwrap()["permissionRoot"], expected);
            assert!(!serde_json::to_string(&error).unwrap().contains("private-"));
        }
    }

    #[test]
    fn read_permission_admission_rejects_write_and_network_fields() {
        let input =
            json!({"readRoots":["/external/images"],"justification":"Read selected images"});
        let read: AdditionalReadPermissions = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(serde_json::to_value(read).unwrap(), input);
        for (field, value) in [
            ("writeRoots", json!([])),
            ("writeRoots", json!(["/external"])),
            ("network", json!(false)),
            ("network", json!(true)),
            ("extra", json!(true)),
        ] {
            let mut invalid = input.clone();
            invalid[field] = value;
            assert!(
                serde_json::from_value::<AdditionalReadPermissions>(invalid).is_err(),
                "{field}"
            );
        }
    }
}
