//! 窗口身份只从 Unix 控制面签发的票据取得。页面刷新更换连接，不更换 PTY 所有者。
use super::{Host, session_commands};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    time::Duration,
};
use tokio::sync::{Mutex, RwLock};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) struct Key(uuid::Uuid, u64);
impl Key {
    pub(super) fn new(client: &str, epoch: u64) -> Result<Self> {
        ensure!(
            (1..=9_007_199_254_740_991).contains(&epoch),
            "INVALID_PARAMS"
        );
        Ok(Self(
            uuid::Uuid::parse_str(client).context("INVALID_PARAMS")?,
            epoch,
        ))
    }
}

#[derive(Default)]
pub(super) struct Registry {
    parents: RefCell<BTreeMap<Key, (String, String)>>,
    windows: RefCell<BTreeMap<Key, Rc<Window>>>,
    connections: RefCell<BTreeMap<String, Key>>,
    sealed: RefCell<BTreeMap<Key, usize>>,
    #[cfg(test)]
    pub(super) reconnect_grace_ms: Cell<Option<u64>>,
}

#[derive(Default)]
struct Resources {
    leases: BTreeMap<String, String>,
    // 只记录本窗口实际派发的启动，查询其他窗口的历史回执不转移所有权。
    starts: BTreeMap<String, Start>,
}
#[derive(Clone)]
struct Start {
    project: String,
    thread: String,
    id: Option<String>,
}
pub(super) struct Window {
    key: Key,
    source: String,
    revision: Cell<u64>,
    closing: Cell<bool>,
    seal_requested: Cell<bool>,
    barrier: RwLock<()>,
    resources: RefCell<Resources>,
    attach: Mutex<()>,
}
impl Registry {
    pub(super) fn check_reservation(&self, key: Key, parent: &str, project: &str) -> Result<()> {
        ensure!(!self.sealed.borrow().contains_key(&key), "FORBIDDEN");
        if let Some((id, p)) = self.parents.borrow().get(&key) {
            ensure!(id == parent && p == project, "FORBIDDEN");
        } else {
            ensure!(!self.windows.borrow().contains_key(&key), "FORBIDDEN");
        }
        Ok(())
    }
    pub(super) fn reserve(&self, key: Key, parent: &str, project: String) {
        self.parents
            .borrow_mut()
            .insert(key, (parent.into(), project));
    }
    pub(super) fn check_parent(&self, key: Key, parent: &str, project: Option<&str>) -> Result<()> {
        self.check_connection(key, parent)?;
        ensure!(
            self.parents
                .borrow()
                .get(&key)
                .is_some_and(|(_, p)| Some(p.as_str()) == project),
            "FORBIDDEN"
        );
        Ok(())
    }
    pub(super) fn check_connection(&self, key: Key, parent: &str) -> Result<()> {
        ensure!(
            self.parents
                .borrow()
                .get(&key)
                .is_some_and(|(id, _)| id == parent)
                && !self.sealed.borrow().contains_key(&key),
            "FORBIDDEN"
        );
        Ok(())
    }
    pub(super) fn revoke(&self, host: &Rc<Host>, parent: &str) {
        let keys = self
            .parents
            .borrow()
            .iter()
            .filter(|(_, v)| v.0 == parent)
            .map(|(k, _)| *k)
            .collect::<Vec<_>>();
        for key in keys {
            self.sealed.borrow_mut().entry(key).or_default();
            if let Some(window) = self.windows.borrow().get(&key) {
                window.seal_requested.set(true);
            }
            let connections = self
                .connections
                .borrow()
                .iter()
                .filter(|(_, k)| **k == key)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            for id in connections {
                self.disconnect(host, &id);
            }
        }
    }
    pub(super) fn bind(&self, key: Key, source: String, connection: &str) -> Result<()> {
        ensure!(!self.sealed.borrow().contains_key(&key), "RESYNC_REQUIRED");
        let mut windows = self.windows.borrow_mut();
        let window = windows.entry(key).or_insert_with(|| {
            Rc::new(Window {
                key,
                source: source.clone(),
                revision: Cell::new(0),
                closing: Cell::new(false),
                seal_requested: Cell::new(false),
                barrier: Default::default(),
                resources: Default::default(),
                attach: Default::default(),
            })
        });
        ensure!(
            window.source == source && !window.closing.get(),
            "FORBIDDEN"
        );
        if self.parents.borrow().contains_key(&key) {
            self.connections
                .borrow_mut()
                .retain(|_, other| *other != key);
        }
        window.revision.set(window.revision.get() + 1);
        self.connections.borrow_mut().insert(connection.into(), key);
        Ok(())
    }
    pub(super) fn disconnect(&self, host: &Rc<Host>, connection: &str) {
        let Some(key) = self.connections.borrow_mut().remove(connection) else {
            return;
        };
        if self.connections.borrow().values().any(|v| *v == key) {
            return;
        }
        let Some(window) = self.windows.borrow().get(&key).cloned() else {
            return;
        };
        let revision = window.revision.get();
        let weak = Rc::downgrade(host);
        let grace = 30_000;
        #[cfg(test)]
        let grace = self.reconnect_grace_ms.get().unwrap_or(grace);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(grace);
        tokio::task::spawn_local(async move {
            tokio::time::sleep_until(deadline).await;
            while let Some(host) = weak.upgrade() {
                let registry = &host.gateway.workbench.windows;
                if window.revision.get() != revision
                    || (window.closing.get() && !window.seal_requested.get())
                    || !registry
                        .windows
                        .borrow()
                        .get(&key)
                        .is_some_and(|w| Rc::ptr_eq(w, &window))
                {
                    break;
                }
                if registry
                    .finish(&host, key, false)
                    .await
                    .is_ok_and(|v| v["cleanupConfirmed"] == true)
                {
                    break;
                }
                // 观察连接暂不可用时保留原回执。重连后由新连接负责下一次结算。
                drop(host);
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
    pub(super) fn owner(&self, connection: &str, params: &Value) -> Result<Option<Rc<Window>>> {
        let key = self.connections.borrow().get(connection).copied();
        let windows = self.windows.borrow();
        let id = params["id"].as_str();
        let request = params["requestId"].as_str();
        let mut required = params["guiOwned"] == true;
        for window in windows.values() {
            let resources = window.resources.borrow();
            if id.is_some_and(|id| {
                resources
                    .starts
                    .values()
                    .any(|s| s.id.as_deref() == Some(id))
            }) || request.is_some_and(|r| resources.starts.contains_key(r))
            {
                ensure!(Some(window.key) == key, "FORBIDDEN");
                required = true;
            }
        }
        if !required {
            return Ok(None);
        }
        let window = windows
            .get(&key.context("FORBIDDEN")?)
            .context("FORBIDDEN")?;
        ensure!(
            !window.closing.get() && params["sourceId"] == window.source,
            "FORBIDDEN"
        );
        Ok(Some(window.clone()))
    }
    pub(super) async fn cancel_all(&self, host: &Host) {
        let keys = self.windows.borrow().keys().copied().collect::<Vec<_>>();
        // 取消停机仍需逐项目核对最终回执，不能以窗口释放代替项目退出证明。
        for result in
            futures_util::future::join_all(keys.into_iter().map(|key| self.settle(host, key))).await
        {
            if !result.is_ok_and(|v| v["cleanupConfirmed"] == true) {
                eprintln!("Host stop: window terminal cleanup pending project shutdown");
            }
        }
    }
    pub(super) async fn settle(&self, host: &Host, key: Key) -> Result<Value> {
        self.finish(host, key, true).await
    }
    pub(super) async fn finish(&self, host: &Host, key: Key, explicit: bool) -> Result<Value> {
        let window = self.windows.borrow().get(&key).cloned();
        let mut count = self.sealed.borrow().get(&key).copied().unwrap_or(0);
        if let Some(window) = window {
            if explicit {
                window.seal_requested.set(true);
            }
            window.closing.set(true);
            let _drain = window.barrier.write().await;
            if !self
                .windows
                .borrow()
                .get(&key)
                .is_some_and(|current| Rc::ptr_eq(current, &window))
            {
                // 先取得写锁的宽限任务可能已经移除窗口，显式退出仍要封存本代。
                count = window.resources.borrow().starts.len();
                if explicit {
                    self.sealed.borrow_mut().insert(key, count);
                }
                return Ok(receipt(key, count, true));
            }
            let (leases, starts) = {
                let mut resources = window.resources.borrow_mut();
                (
                    std::mem::take(&mut resources.leases),
                    resources.starts.clone(),
                )
            };
            count = starts.len();
            // 一次关闭本代的所有专用连接。Core 的连接回收屏障覆盖在途启动，随后按原进程核对清理回执。
            for (project, lease) in leases {
                if host
                    .schedules
                    .connections
                    .workbench_detach(host, &project, &lease)
                    .is_err()
                {
                    window.resources.borrow_mut().leases.insert(project, lease);
                }
            }
            let confirmed =
                window.resources.borrow().leases.is_empty() && verify_cleanup(host, &starts).await;
            if !confirmed {
                window.closing.set(window.seal_requested.get());
                return Ok(receipt(key, count, false));
            }
            if window.seal_requested.get() {
                self.sealed.borrow_mut().insert(key, count);
            }
            self.windows.borrow_mut().remove(&key);
            self.connections.borrow_mut().retain(|_, k| *k != key);
        }
        if explicit {
            self.sealed.borrow_mut().insert(key, count);
        }
        Ok(receipt(key, count, true))
    }
}
fn receipt(key: Key, count: usize, confirmed: bool) -> Value {
    json!({"clientInstanceId":key.0,"windowEpoch":key.1,"cleanupConfirmed":confirmed,"terminals":count})
}

async fn verify_cleanup(host: &Host, starts: &BTreeMap<String, Start>) -> bool {
    let threads = starts
        .values()
        .map(|s| (&s.project, &s.thread))
        .collect::<BTreeSet<_>>();
    let checks = threads.into_iter().map(|(project, thread)| async move {
        if host.slots.borrow().get(project).is_some_and(|slot| {
            slot.state == "stopped"
                && !slot.uncertain_start
                && slot.service.is_none()
                && slot.writer.is_none()
        }) {
            return true;
        }
        let connections = &host.schedules.connections;
        let Ok((service, generation, connection)) = connections.shared_identity(host, project)
        else {
            return false;
        };
        let mut ids = Vec::new();
        for (request, start) in starts
            .iter()
            .filter(|(_, s)| s.project == *project && s.thread == *thread)
        {
            if let Some(id) = &start.id {
                ids.push(id.clone());
                continue;
            }
            // 启动已发出但专用连接丢失响应时，只查原请求，不能重放创建或推测已清理。
            let Ok(response) = connections
                .shared_workbench_request(
                    host,
                    project,
                    (&service, &generation, &connection),
                    "areal/request/read",
                    json!({"requestId":request,"threadId":thread}),
                )
                .await
            else {
                return false;
            };
            let Some(id) = response["result"]["data"]
                .as_array()
                .and_then(|rows| {
                    rows.iter().find(|row| {
                        row["requestId"] == *request
                            && row["method"] == "areal/process/start"
                            && row["threadId"] == *thread
                            && row["status"] == "completed"
                    })
                })
                .and_then(|row| row["result"]["id"].as_str())
            else {
                return false;
            };
            ids.push(id.to_owned());
        }
        loop {
            let Ok(response) = connections
                .shared_workbench_request(
                    host,
                    project,
                    (&service, &generation, &connection),
                    "areal/process/list",
                    json!({"threadId":thread}),
                )
                .await
            else {
                return false;
            };
            let Some(rows) = response["result"]["data"].as_array() else {
                return false;
            };
            if ids.iter().all(|id| {
                rows.iter()
                    .any(|row| row["id"] == *id && row["cleanupConfirmed"] == true)
            }) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    });
    tokio::time::timeout(
        Duration::from_millis(900),
        futures_util::future::join_all(checks),
    )
    .await
    .is_ok_and(|v| v.into_iter().all(|ok| ok))
}

impl Window {
    pub(super) fn digest_scope(&self) -> Value {
        json!([self.key.0, self.key.1])
    }
    pub(super) async fn execute(
        self: Rc<Self>,
        host: &Rc<Host>,
        connection: &str,
        params: Value,
    ) -> Result<Value> {
        let host = host.clone();
        let connection = connection.to_owned();
        // 启动不能随 WS 请求任务被取消，否则已派发的原操作无法加入结算屏障。
        if params["operation"] == "processStart" || params["operation"] == "processSubmission" {
            let execution = host.execution()?;
            return tokio::task::spawn_local(async move {
                let _execution = execution;
                self.run(&host, &connection, &params).await
            })
            .await?;
        }
        self.run(&host, &connection, &params).await
    }
    async fn run(&self, host: &Rc<Host>, connection: &str, params: &Value) -> Result<Value> {
        let operation = params["operation"].as_str().context("INVALID_PARAMS")?;
        let start = operation == "processStart";
        let recovery = operation == "processSubmission";
        let _read = if start || recovery {
            Some(self.barrier.read().await)
        } else {
            None
        };
        ensure!(!self.closing.get(), "RESYNC_REQUIRED");
        let thread = params["threadId"].as_str().context("INVALID_PARAMS")?;
        let request = params["requestId"].as_str().unwrap_or_default();
        let scope = session_commands::resolve_project_scope(
            host,
            &self.source,
            params,
            matches!(
                operation,
                "processStart"
                    | "processTerminate"
                    | "processResize"
                    | "processWrite"
                    | "processCloseStdin"
            ),
            start,
        )
        .await?;
        let project = &scope.canonical_id;
        let windows = &host.gateway.workbench.windows;
        let current = || -> Result<()> {
            if let Some((parent, target)) = windows.parents.borrow().get(&self.key) {
                ensure!(
                    target == project
                        && windows.connections.borrow().get(connection) == Some(&self.key)
                        && host.gateway.workbench.desktop.parent(parent)
                        && !windows.sealed.borrow().contains_key(&self.key),
                    "FORBIDDEN"
                );
            }
            Ok(())
        };
        current()?;
        if let Some(id) = params["id"].as_str() {
            ensure!(
                self.resources
                    .borrow()
                    .starts
                    .values()
                    .any(|s| s.project == *project
                        && s.thread == thread
                        && s.id.as_deref() == Some(id)),
                "FORBIDDEN"
            );
        }
        if recovery && !self.resources.borrow().starts.contains_key(request) {
            // 新窗口只能核对已清理的历史，不取得仍在运行的旧窗口句柄。
            let original = host
                .gateway
                .workbench
                .manage_service
                .read_rpc(host, &self.source, params.clone())
                .await?;
            return Ok(if original["result"]["closed"] == true {
                original
            } else {
                json!({"confirmed":false})
            });
        }
        let connections = &host.schedules.connections;
        let lease = {
            let _attach = self.attach.lock().await;
            ensure!(!self.closing.get(), "RESYNC_REQUIRED");
            let existing = self.resources.borrow().leases.get(project).cloned();
            if let Some(lease) = existing.as_ref()
                && connections.workbench_identity(host, project, lease).is_ok()
            {
                lease.clone()
            } else {
                if let Some(stale) = existing {
                    connections.workbench_detach(host, project, &stale)?;
                    self.resources.borrow_mut().leases.remove(project);
                }
                ensure!(start, "RESYNC_REQUIRED");
                let attached = connections
                    .workbench_attach(host, project, Some("terminal"))
                    .await?;
                let lease = attached["lease"]
                    .as_str()
                    .context("INVALID_RESPONSE")?
                    .to_owned();
                self.resources
                    .borrow_mut()
                    .leases
                    .insert(project.clone(), lease.clone());
                lease
            }
        };
        current()?;
        if start || recovery {
            crate::wire::request_id(request)?;
            // 两个窗口可同时完成异步工作区解析。派发前在同一轮事件循环内复核并登记归属。
            ensure!(
                !host
                    .gateway
                    .workbench
                    .windows
                    .windows
                    .borrow()
                    .values()
                    .any(|other| other.key != self.key
                        && other.resources.borrow().starts.contains_key(request)),
                "FORBIDDEN"
            );
            let mut resources = self.resources.borrow_mut();
            let row = resources
                .starts
                .entry(request.into())
                .or_insert_with(|| Start {
                    project: project.clone(),
                    thread: thread.into(),
                    id: None,
                });
            ensure!(row.project == *project && row.thread == thread, "FORBIDDEN");
        }
        let result = host
            .gateway
            .workbench
            .manage_service
            .terminal_command(host, &self.source, &scope, &lease, params)
            .await;
        if start || recovery {
            let absent = start
                && result.is_err()
                && matches!(
                    super::workbench_submissions::find(host, project, request).await,
                    Ok(None)
                );
            let mut resources = self.resources.borrow_mut();
            if let Ok(value) = &result {
                let process = if recovery { &value["result"] } else { value };
                if let Some(id) = process["id"].as_str()
                    && let Some(row) = resources.starts.get_mut(request)
                {
                    row.id = Some(id.into());
                }
            } else if start
                && let Err(e) = &result
                // 派发前的本地错误没有 journal 准入记录。无法核对或已派发时继续保留归属。
                && (super::manage_service::rejection(e).is_some()
                    || absent)
                && resources
                    .starts
                    .get(request)
                    .is_some_and(|row| row.id.is_none())
            {
                resources.starts.remove(request);
            }
        } else if operation == "processTerminate"
            && result
                .as_ref()
                .is_ok_and(|v| v["accepted"] == true || v["cleanupConfirmed"] == true)
            && let Some(id) = params["id"].as_str()
        {
            self.resources.borrow_mut().starts.retain(|_, row| {
                row.project != *project || row.thread != thread || row.id.as_deref() != Some(id)
            });
        }
        result
    }
}
