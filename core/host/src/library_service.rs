//! Host 资料库入口：依赖只读快照，整理和事件更新共用同步单写事务。
use super::{
    Ensure, Host,
    library_commands::{self, ContextView},
    library_store, worktree_catalog,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, rc::Rc};

#[cfg(test)]
tokio::task_local! {
    // 路由夹具只提供已连接的 Core，不能为它再拉起项目服务。
    pub(super) static CONNECTED_FIXTURE: (Rc<Host>, String);
}

async fn ensure_owner(host: &Rc<Host>, project: &str) -> Result<()> {
    #[cfg(test)]
    if CONNECTED_FIXTURE
        .try_with(|(owner, id)| Rc::ptr_eq(host, owner) && project == id)
        .unwrap_or(false)
    {
        host.schedules.connections.shared_identity(host, project)?;
        return Ok(());
    }
    host.ensure(Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        project_id: project.to_owned(),
        no_auto_restart: false,
        resume_scheduling: false,
        launch_inputs: None,
        credentials: BTreeMap::new(),
    })
    .await?;
    Ok(())
}

fn bindings(host: &Host, source: &str) -> Result<Vec<(String, String)>> {
    let registrations: Vec<_> = host
        .slots
        .borrow()
        .values()
        .map(|s| s.registration.clone())
        .collect();
    host.migration.workbench_bindings(source, &registrations)
}
async fn rpc(host: &Host, project: &str, method: &str, params: Value) -> Result<Value> {
    let scope = host.schedules.connections.shared_identity(host, project)?;
    host.schedules
        .connections
        .remote_request(
            host,
            project,
            (&scope.0, &scope.1, &scope.2),
            method,
            params,
        )
        .await
}
async fn summaries(host: &Host, project: &str) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut cursor = Value::Null;
    let mut cursors = Vec::new();
    loop {
        let result = rpc(
            host,
            project,
            "thread/list",
            json!({"limit":100,"cursor":cursor}),
        )
        .await?;
        rows.extend(
            result["data"]
                .as_array()
                .context("INVALID_RESPONSE")?
                .iter()
                .cloned(),
        );
        ensure!(rows.len() <= 65536, "LIMIT_EXCEEDED");
        cursor = result["nextCursor"].clone();
        if cursor.is_null() {
            ensure!(result["complete"] != false, "RESYNC_REQUIRED");
            break;
        }
        ensure!(
            cursor.is_string() && !cursors.contains(&cursor),
            "RESYNC_REQUIRED"
        );
        cursors.push(cursor.clone());
    }
    Ok(rows)
}

pub(super) fn desktop_network_settings(library: &Value) -> Value {
    let settings = &library["settings"];
    let setting = |key| settings[key].as_str().unwrap_or("");
    // 旧资料库可能带含鉴权信息的代理 URL；窗口只接收当前准入允许的设置。
    let proxy =
        crate::network::validate_setting("httpProxy", setting("httpProxy")).unwrap_or_default();
    let bypass = crate::network::validate_setting("httpProxyNoProxy", setting("httpProxyNoProxy"))
        .unwrap_or_default();
    let ca = setting("httpProxyCaCertPath");
    let ca = if ca.len() <= 4096
        && !ca.chars().any(char::is_control)
        && std::path::Path::new(ca).is_absolute()
    {
        ca
    } else {
        ""
    };
    json!({"httpProxy":proxy,"httpProxyNoProxy":bypass,"httpProxyCaCertPath":ca})
}

#[cfg(test)]
#[test]
fn desktop_network_settings_only_publish_supported_fields() {
    let library = json!({"settings":{
        "httpProxy":"http://user:password@localhost:7890",
        "httpProxyNoProxy":"localhost, 127.0.0.1",
        "httpProxyCaCertPath":"/fixture/root.pem",
        "unrelated":"private",
    }});
    assert_eq!(
        desktop_network_settings(&library),
        json!({"httpProxy":"","httpProxyNoProxy":"127.0.0.1,localhost","httpProxyCaCertPath":"/fixture/root.pem"})
    );
}

pub(super) async fn command(host: &Rc<Host>, source: &str, params: Value) -> Result<Value> {
    ensure!(
        host.gateway.workbench.backend_has_source(source),
        "CAPABILITY_UNAVAILABLE"
    );
    if params["operation"] == "settings"
        && !params["key"]
            .as_str()
            .is_some_and(library_commands::navigation_setting)
    {
        let value = library_store::change(host, source, |state| {
            library_commands::apply(state, &params, &ContextView::default())
        })?;
        if matches!(
            params["key"].as_str(),
            Some("httpProxy" | "httpProxyNoProxy" | "httpProxyCaCertPath")
        ) {
            host.schedules
                .connections
                .frontend_network_settings(source, desktop_network_settings(&value));
        }
        return Ok(value);
    }
    let home = library_store::source_home(host, source)?;
    let mut projects = worktree_catalog::saved_projects(&home)?;
    let aliases = bindings(host, source)?;
    // 旧目录中的行不能恢复已被来源隔离的别名。
    let available: std::collections::BTreeSet<_> =
        aliases.iter().map(|(_, alias)| alias.as_str()).collect();
    if let Some(id) = params["projectId"].as_str() {
        ensure!(available.contains(id), "RESOURCE_UNAVAILABLE");
    }
    projects.retain(|row| row["id"].as_str().is_some_and(|id| available.contains(id)));
    let current = library_store::read_source(host, source)?;
    let mut context = ContextView {
        projects,
        ..Default::default()
    };
    let shell = host.read_models.shell(host).await?;
    for project in &context.projects {
        let id = project["id"].as_str().context("INVALID_RESPONSE")?;
        let mut ids = Vec::new();
        for owner in worktree_catalog::owners(&home, id)? {
            let owner = owner["id"].as_str().context("INVALID_RESPONSE")?;
            let live = shell.projects.iter().find(|p| {
                p.alias
                    .as_ref()
                    .is_some_and(|a| a.source_id == source && a.project_id == owner)
            });
            let data = match live.map(|p| &p.summaries) {
                Some(crate::shell::Summaries::Fresh { items }) => {
                    items.iter().map(|s| s.id.clone()).collect()
                }
                _ => current["projects"][owner]["navigationSummaries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["id"].as_str().map(str::to_owned))
                    .collect::<Vec<_>>(),
            };
            ids.extend(data);
        }
        if ids.is_empty() {
            let prefix = format!("{id}:");
            ids.extend(
                current["threads"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .filter_map(|k| k.strip_prefix(&prefix).map(str::to_owned)),
            );
        }
        context.summaries.insert(id.to_owned(), ids);
    }
    // CLI 登记没有 GUI 的 projects.json 行，侧栏沿用 Shell 发布的原生身份和会话目录。
    for project in &shell.projects {
        let id = &project.project_id;
        if aliases
            .iter()
            .any(|(canonical, alias)| canonical == id && alias == id)
            && !context.projects.iter().any(|row| row["id"] == *id)
        {
            context
                .projects
                .push(json!({"id":id,"root":project.workspace}));
            if let crate::shell::Summaries::Fresh { items } = &project.summaries {
                context.summaries.insert(
                    id.clone(),
                    items.iter().map(|item| item.id.clone()).collect(),
                );
            }
        }
    }
    for cloud in host
        .gateway
        .workbench
        .cloud
        .sessions
        .dependencies(host, source)?
    {
        context.readable.push((
            cloud["projectId"]
                .as_str()
                .context("INVALID_RESPONSE")?
                .into(),
            cloud["threadId"]
                .as_str()
                .context("INVALID_RESPONSE")?
                .into(),
        ));
    }
    if params["operation"] == "readThread"
        && let (Some(project), Some(thread)) =
            (params["projectId"].as_str(), params["threadId"].as_str())
        && let Some((canonical, _)) = aliases.iter().find(|(_, alias)| alias == project)
        && rpc(
            host,
            canonical,
            "thread/read",
            json!({"threadId":thread,"includeTurns":false}),
        )
        .await
        .is_ok()
    {
        context.readable.push((project.into(), thread.into()));
    }
    if params["operation"] == "hideProject" && params["hidden"] == true {
        for owner in worktree_catalog::owners(
            &home,
            params["projectId"].as_str().context("INVALID_PARAMS")?,
        )? {
            let id = owner["id"].as_str().context("INVALID_RESPONSE")?;
            let canonical = &aliases
                .iter()
                .find(|(_, alias)| alias == id)
                .context("RESOURCE_UNAVAILABLE")?
                .0;
            ensure_owner(host, canonical).await?;
            for summary in summaries(host, canonical).await? {
                let result = rpc(
                    host,
                    canonical,
                    "thread/read",
                    json!({"threadId":summary["id"],"includeTurns":true}),
                )
                .await?;
                let thread = &result["thread"];
                ensure!(
                    !thread["turns"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|t| t["status"] == "inProgress")
                        && !thread["desktop"]["queue"]["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|i| i["status"] == "pending" || i["status"] == "running"),
                    "工作区仍有活动任务或排队消息，请先处理后再移出侧边栏"
                );
            }
        }
    }
    ensure!(
        host.gateway.workbench.backend_has_source(source),
        "RESYNC_REQUIRED"
    );
    let value = library_store::change(host, source, |state| {
        library_commands::apply(state, &params, &context)
    })?;
    Ok(value)
}

pub(super) fn record_summaries(
    host: &Host,
    source: &str,
    alias: &str,
    summaries: &[Value],
) -> Result<()> {
    let rows: Vec<_> = summaries.iter().map(|summary| {
        let mut row = json!({"id":summary["id"],"desktop":{"archived":summary["desktop"]["archived"]==true}});
        for key in ["parentThreadId","name","preview"] { if summary[key].is_string() { row[key] = summary[key].clone(); } }
        for key in ["createdAt","updatedAt"] { if summary[key].is_number() { row[key] = summary[key].clone(); } }
        if summary["conversation"]["kind"].is_string() { row["conversation"] = json!({"kind":summary["conversation"]["kind"]}); }
        row
    }).collect();
    library_store::change(host, source, |state| {
        let meta = state["projects"]
            .as_object_mut()
            .unwrap()
            .entry(alias)
            .or_insert_with(|| json!({}));
        meta["navigationSummaries"] = json!(rows);
        Ok(())
    })?;
    Ok(())
}

pub(super) fn core_event(host: &Rc<Host>, project: &str, event: &Value) -> Result<()> {
    if event["method"] == "areal/task/updated" {
        if host.gateway.workbench.active_source().is_none() {
            return Ok(());
        }
        let host = host.clone();
        let project = project.to_owned();
        let task_id = event["params"]["taskId"].clone();
        tokio::task::spawn_local(async move {
            let result: Result<()> = async {
                let task = rpc(
                    &host,
                    &project,
                    "areal/task/read",
                    json!({"taskId":task_id}),
                )
                .await?;
                record_scheduled(&host, &project, &task).await
            }
            .await;
            if result.is_err() {
                eprintln!("Host library scheduled observation failed");
            }
        });
        return Ok(());
    }
    let method = event["method"].as_str().unwrap_or("");
    if !["thread/started", "turn/started", "turn/completed"].contains(&method) {
        return Ok(());
    }
    let params = &event["params"];
    let Some(thread) = params["threadId"]
        .as_str()
        .or_else(|| params["thread"]["id"].as_str())
    else {
        return Ok(());
    };
    let completion = (method == "turn/completed")
        .then(|| {
            params["turn"]["id"]
                .as_str()
                .or_else(|| params["turnId"].as_str())
        })
        .flatten();
    record_thread_activity(host, project, thread, completion)
}

pub(super) fn record_thread_activity(
    host: &Rc<Host>,
    project: &str,
    thread: &str,
    completion: Option<&str>,
) -> Result<()> {
    let Some(source) = host.gateway.workbench.active_source() else {
        return Ok(());
    };
    let aliases = bindings(host, &source)?;
    let Some((_, alias)) = aliases.iter().find(|(canonical, _)| canonical == project) else {
        return Ok(());
    };
    let home = library_store::source_home(host, &source)?;
    let projects = worktree_catalog::saved_projects(&home)?;
    let logical = projects
        .iter()
        .find(|p| p["id"] == *alias)
        .and_then(|p| p["logicalProjectId"].as_str())
        .unwrap_or(alias);
    library_store::change(host, &source, |state| {
        let meta = state["projects"]
            .as_object_mut()
            .unwrap()
            .entry(logical)
            .or_insert_with(|| json!({}));
        let mut order = vec![json!(thread)];
        order.extend(
            meta["threadOrder"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|id| *id != thread)
                .cloned(),
        );
        meta["threadOrder"] = json!(order);
        if let Some(completion) = completion {
            let meta = state["threads"]
                .as_object_mut()
                .unwrap()
                .entry(format!("{logical}:{thread}"))
                .or_insert_with(|| json!({}));
            if meta["completionId"] != completion {
                meta["completionId"] = json!(completion);
                meta["unread"] = json!(true);
            }
        }
        Ok(())
    })?;
    let host = host.clone();
    let canonical = project.to_owned();
    let alias = alias.clone();
    let thread = thread.to_owned();
    tokio::task::spawn_local(async move {
        let result: Result<()> = async {
            let reply = rpc(
                &host,
                &canonical,
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
            )
            .await?;
            ensure!(
                host.gateway.workbench.backend_has_source(&source),
                "RESYNC_REQUIRED"
            );
            let current = library_store::read_source(&host, &source)?;
            let mut rows = current["projects"][&alias]["navigationSummaries"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            rows.retain(|s| s["id"] != thread);
            rows.push(reply["thread"].clone());
            record_summaries(&host, &source, &alias, &rows)?;
            Ok(())
        }
        .await;
        if result.is_err() {
            eprintln!("Host library summary observation failed");
        }
    });
    Ok(())
}

pub(super) async fn record_scheduled_baseline(
    host: &Rc<Host>,
    project: &str,
    rows: &[Value],
) -> Result<()> {
    let scheduled: Vec<&Value> = rows
        .iter()
        .filter(|row| row["mode"] == "scheduled")
        .collect();
    if scheduled.is_empty() {
        return Ok(());
    }
    let Some(source) = host.gateway.workbench.active_source() else {
        return Ok(());
    };
    let aliases = bindings(host, &source)?;
    let Some((_, alias)) = aliases.iter().find(|(canonical, _)| canonical == project) else {
        return Ok(());
    };
    let home = library_store::source_home(host, &source)?;
    let projects = worktree_catalog::saved_projects(&home)?;
    let logical = projects
        .iter()
        .find(|p| p["id"] == *alias)
        .and_then(|p| p["logicalProjectId"].as_str())
        .unwrap_or(alias)
        .to_owned();
    let mut library_threads = library_store::read_source(host, &source)?["threads"].clone();
    for row in scheduled {
        // 目录行已明确无任何运行记录时跳过逐条 RPC，避免无谓阻塞目录观察。
        if row.get("runs").is_none() && row.get("latestRun").is_some_and(Value::is_null) {
            continue;
        }
        let owned_task;
        let task = if row.get("runs").and_then(Value::as_array).is_some() {
            row
        } else {
            owned_task = rpc(
                host,
                project,
                "areal/task/read",
                json!({"taskId":row["id"]}),
            )
            .await?;
            &owned_task
        };
        record_scheduled_with_context(host, project, &source, &logical, &mut library_threads, task)
            .await?;
    }
    Ok(())
}

async fn record_scheduled_with_context(
    host: &Rc<Host>,
    project: &str,
    source: &str,
    logical: &str,
    library_threads: &mut Value,
    task: &Value,
) -> Result<()> {
    if task["mode"] != "scheduled" {
        return Ok(());
    }
    for run in task["runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|run| run["status"] == "completed")
    {
        let Some(thread) = run["threadId"].as_str() else {
            continue;
        };
        let key = format!("{logical}:{thread}");
        if library_threads[&key]["scheduledCompletionId"] == run["id"] {
            continue;
        }
        let reply = rpc(
            host,
            project,
            "thread/read",
            json!({"threadId":thread,"includeTurns":true}),
        )
        .await?;
        let completion = reply["thread"]["turns"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|turn| turn["status"] == "completed")
            .and_then(|turn| turn["id"].as_str());
        let Some(completion) = completion else {
            continue;
        };
        ensure!(
            host.gateway.workbench.backend_has_source(source),
            "RESYNC_REQUIRED"
        );
        library_store::change(host, source, |state| {
            let meta = state["threads"]
                .as_object_mut()
                .unwrap()
                .entry(key.clone())
                .or_insert_with(|| json!({}));
            if meta["scheduledCompletionId"] == run["id"] {
                return Ok(());
            }
            meta["scheduledCompletionId"] = run["id"].clone();
            if meta["completionId"] != completion {
                meta["completionId"] = json!(completion);
                meta["unread"] = json!(true);
            }
            Ok(())
        })?;
        library_threads[&key]["scheduledCompletionId"] = run["id"].clone();
    }
    Ok(())
}

async fn record_scheduled(host: &Rc<Host>, project: &str, task: &Value) -> Result<()> {
    if task["mode"] != "scheduled" {
        return Ok(());
    }
    let Some(source) = host.gateway.workbench.active_source() else {
        return Ok(());
    };
    let aliases = bindings(host, &source)?;
    let Some((_, alias)) = aliases.iter().find(|(canonical, _)| canonical == project) else {
        return Ok(());
    };
    let home = library_store::source_home(host, &source)?;
    let projects = worktree_catalog::saved_projects(&home)?;
    let logical = projects
        .iter()
        .find(|p| p["id"] == *alias)
        .and_then(|p| p["logicalProjectId"].as_str())
        .unwrap_or(alias);
    let mut library_threads = library_store::read_source(host, &source)?["threads"].clone();
    record_scheduled_with_context(host, project, &source, logical, &mut library_threads, task).await
}
