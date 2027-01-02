use crate::wire;

// 桌面验收前只允许显式开启隔离试用。
const SWARM_V1_ENABLED: bool = false;

pub(super) const WRITES: &[&str] = &[
    "swarm.open",
    "swarm.update",
    "swarm.close",
    "swarm.member.spawn",
    "swarm.member.control",
    "swarm.member.send",
    "swarm.board.post",
];
const QUERIES: &[&str] = &["swarm.read", "swarm.board.list", "swarm.member.diff"];
const CONTROLS: &[&str] = &["swarm.subscribe", "swarm.unsubscribe"];

pub(super) fn reads() -> impl Iterator<Item = &'static str> {
    QUERIES.iter().chain(CONTROLS).copied()
}

pub(super) fn registered(method: &str) -> bool {
    WRITES.contains(&method) || reads().any(|m| m == method)
}

impl super::gateway_owner::Gateway {
    pub(super) fn negotiate_swarm(&self, offered: bool) -> bool {
        #[cfg(test)]
        if self.enable_swarm.get() {
            return offered;
        }
        (SWARM_V1_ENABLED
            || std::env::var_os("AREAL_SWARM_V1").as_deref() == Some(std::ffi::OsStr::new("1")))
            && offered
    }
}

// 只处理已登记的方法。权限检查先于解析业务参数、查找项目和写入日志。
pub(super) fn route(method: &str, negotiated: bool, can_write: bool) -> Option<anyhow::Error> {
    if !registered(method) {
        return None;
    }
    if WRITES.contains(&method) && !can_write {
        return Some(wire::error("FORBIDDEN", "Swarm write permission required"));
    }
    if !negotiated {
        return Some(wire::error(
            "CAPABILITY_UNAVAILABLE",
            "Swarm capability not negotiated",
        ));
    }
    None
}
use super::{Host, schedule_connection::CoreSession};
use anyhow::{Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    time::Duration,
};
use tokio::sync::{Mutex, Notify};
#[path = "swarm/events.rs"]
mod events;
#[path = "swarm/lifecycle.rs"]
mod lifecycle;
#[path = "swarm/native.rs"]
mod native;
#[path = "swarm/payload.rs"]
mod payload;
#[path = "swarm/store.rs"]
mod store;
#[path = "swarm/waits.rs"]
mod waits;
pub(super) use events::Feed;
pub(super) use lifecycle::{disconnected, invalidate, rebind};
use native::MemberRuntimeAdapter;
use store::{Store, now, uid};
const COORD: &str = "coordinator";
const GIT_REQUIRED: &str = "Git repository required for worktree isolation";
const INVALID: &str = "INVALID_PARAMS";
const UNAVAILABLE: &str = "CORE_UNAVAILABLE";
const RPC_LIMIT: usize = 768 * 1024;
fn err(code: &'static str) -> anyhow::Error {
    wire::error(code, code)
}
fn text<'a>(p: &'a Value, k: &str) -> Result<&'a str> {
    p[k].as_str().ok_or_else(|| err(INVALID))
}
fn compact(mut v: Value) -> Value {
    v.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    v
}
fn array(p: &Value, k: &str) -> Value {
    p.get(k).cloned().unwrap_or_else(|| json!([]))
}
fn binding_key(host: &Host, project: &str) -> Result<String> {
    let slots = host.slots.borrow();
    let s = slots.get(project).ok_or_else(|| err("FORBIDDEN"))?;
    Ok(Host::data_service_id(&s.registration.data_dir))
}
type Key = (String, String);
#[derive(Default)]
pub(super) struct Live {
    cores: RefCell<BTreeMap<String, Rc<CoreSession>>>,
    connecting: Mutex<()>,
    deliveries: RefCell<BTreeMap<Key, Rc<Mutex<()>>>>,
    refreshing: RefCell<BTreeMap<Key, Rc<Mutex<()>>>>,
    active: RefCell<BTreeMap<String, usize>>,
    observing_working: RefCell<BTreeMap<Key, String>>,
    closing: RefCell<BTreeSet<String>>,
    graceful_close: RefCell<BTreeSet<String>>,
    queued: RefCell<BTreeMap<Key, BTreeSet<String>>>,
    interactions: RefCell<BTreeMap<Key, Vec<Value>>>,
    pending: RefCell<BTreeMap<Key, waits::Wake>>,
    timer: Notify,
    changed: Notify,
    subscriptions: events::Subscriptions,
}
pub(super) struct Bus {
    store: Store,
    generation: String,
    live: Rc<Live>,
}
impl std::ops::Deref for Bus {
    type Target = Live;
    fn deref(&self) -> &Live {
        &self.live
    }
}
impl Host {
    fn swarm_bus(&self) -> Result<&Bus> {
        if let Some(bus) = self.gateway.swarm.get() {
            return Ok(bus);
        }
        let store = Store::open(&self.home.join("host"))?;
        Ok(self.gateway.swarm.get_or_init(|| Bus {
            store,
            generation: self.identity.generation.clone(),
            live: Rc::default(),
        }))
    }
    pub(super) fn swarm_project(&self, id: &str) -> Result<String> {
        let (project, key) = self
            .swarm_bus()?
            .store
            .0
            .query_row(
                "SELECT logical_project_id,store_binding FROM swarms WHERE swarm_id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
            .ok_or_else(|| err("SWARM_NOT_FOUND"))?;
        ensure!(binding_key(self, &project)? == key, err("TARGET_CHANGED"));
        Ok(project)
    }
    pub(super) async fn swarm_request(
        self: &Rc<Self>,
        feed: &Feed,
        method: &str,
        p: &Value,
    ) -> Result<Value> {
        payload::validate(method, p)?;
        let _execution = WRITES
            .contains(&method)
            .then(|| self.execution())
            .transpose()?;
        let bus = self.swarm_bus()?;
        let result = Box::pin(bus.dispatch(self, feed, method, p, None, false))
            .await
            .map_err(|e| {
                e.downcast_ref::<wire::Error>().map_or_else(
                    || err(UNAVAILABLE),
                    |error| {
                        if error.message == GIT_REQUIRED {
                            wire::error(error.code, GIT_REQUIRED)
                        } else {
                            err(error.code)
                        }
                    },
                )
            })?;
        payload::sanitize_and_bound_swarm_payload(result, false)
    }
    fn enabled_swarm(&self) -> Result<Option<&Bus>> {
        if self.gateway.negotiate_swarm(true) {
            self.swarm_bus().map(Some)
        } else {
            Ok(None)
        }
    }
    // 与后台保活不同，Host 停机可以跨代恢复持久化的等待和关闭意图。
    pub(super) fn swarm_blocks_host_stop(&self) -> Result<bool> {
        let Some(b) = self.enabled_swarm()? else {
            return Ok(false);
        };
        if !b.active.borrow().is_empty()
            || !b.pending.borrow().is_empty()
            || !b.closing.borrow().is_empty()
            || !b.observing_working.borrow().is_empty()
        {
            return Ok(true);
        }
        // 首次 setup 和 retrySetup 均由 Host 异步执行，只有本代运行中的 Swarm 工作树阻止停机。
        let setting_up: bool = b.store.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM worktrees w JOIN worktree_requests r USING(worktree_id,logical_project_id)
             JOIN swarm_members m ON m.worktree_request_id=w.external_request_id
                AND m.execution_project_id=w.execution_project_id
             WHERE w.setup_state='running' AND w.setup_request_id IS NOT NULL AND w.setup_process_id IS NOT NULL
             AND json_extract(r.result_json,'$.setup.generation')=?)",
            [&self.identity.generation],
            |r| r.get(0),
        )?;
        if setting_up {
            return Ok(true);
        }
        // The TEMP view only exposes generations bound on this Bus.
        Ok(b.store.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM current_swarm_members
             WHERE live_generation IS NOT NULL AND state!='retired'
             AND (state='working' OR active_turn_id IS NOT NULL OR blocked_reason='permission_pending'))",
            [],
            |r| r.get(0),
        )?)
    }
    pub(super) fn swarm_demand(&self, project: Option<&str>) -> Result<bool> {
        let Some(b) = self.enabled_swarm()? else {
            return Ok(false);
        };
        let active = b.active.borrow();
        let pending = b.pending.borrow();
        let closing = b.closing.borrow();
        let observing = b.observing_working.borrow();
        if !active.is_empty() || !pending.is_empty() || !closing.is_empty() || !observing.is_empty()
        {
            // 退休后的独占工作树仍可停机，不能因其他项目有在途操作而拦截。
            if project.is_none()
                || b.tasks(project, None)?.into_iter().any(|(id, name, _)| {
                    active.contains_key(&id)
                        || closing.contains(&id)
                        || pending.contains_key(&(id.clone(), name.clone()))
                        || observing.contains_key(&(id, name))
                })
            {
                return Ok(true);
            }
        }
        Ok(b.store.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM swarms s LEFT JOIN current_swarm_members m USING(swarm_id)
              WHERE (?1 IS NULL OR (m.execution_project_id=?1 AND m.state!='retired'))
              AND (s.status='closing' OR (m.live_generation IS NOT NULL AND m.state!='retired' AND
                (m.state='working' OR m.active_turn_id IS NOT NULL OR m.blocked_reason='permission_pending')) OR EXISTS(
                SELECT 1 FROM swarm_waits w WHERE w.swarm_id=m.swarm_id
                AND w.waiter_member_id=m.member_id AND w.status='armed'
                AND (w.deadline_at_ms IS NOT NULL OR EXISTS(
                  SELECT 1 FROM swarm_members other WHERE other.swarm_id=m.swarm_id
                  AND other.member_id!=m.member_id AND other.state IN ('starting','working'))))))",
            [project],
            |r| r.get(0),
        )?)
    }
    pub(super) fn swarm_guard(
        &self,
        project: &str,
        thread: &str,
        options: Option<&Value>,
    ) -> Result<()> {
        let Some(b) = self.enabled_swarm()? else {
            return Ok(());
        };
        if let Some(o) = options
            && o["readOnly"] != true
        {
            let locked=b.store.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members WHERE execution_project_id=? AND thread_id=? AND read_only=1 AND state!='retired')",[project,thread],|r|r.get::<_,bool>(0))?;
            ensure!(!locked, err("FORBIDDEN"));
        }
        Ok(())
    }
    /// Protect worktrees from deletion/reconciliation while an active member
    /// still owns them. The coordinator checkout has no request id, so match
    /// it through the execution project registered in `worktrees`.
    pub(super) fn swarm_protects(&self, request: &str) -> Result<bool> {
        self.swarm_protects_delete(request, false)
    }
    pub(super) fn swarm_protects_delete(&self, request: &str, automatic: bool) -> Result<bool> {
        // Existing owners remain authoritative even when Swarm negotiation
        // is disabled on a later Host generation.
        let db = crate::host_db::domain(&self.home.join("host"), "swarm")?;
        Ok(db.query_row(
            "SELECT EXISTS(
            SELECT 1 FROM swarm_members m JOIN swarms s USING(swarm_id)
            WHERE m.worktree_request_id=? AND s.status!='closed' AND (? OR m.state!='retired')
            UNION ALL
            SELECT 1 FROM swarm_members m JOIN swarms s USING(swarm_id)
            JOIN worktrees w ON w.execution_project_id=m.execution_project_id
            WHERE m.member_id='coordinator' AND w.external_request_id=? AND s.status!='closed'
        )",
            params![request, automatic, request],
            |r| r.get(0),
        )?)
    }

    pub(super) fn swarm_protects_land(&self, request: &str) -> Result<bool> {
        let db = crate::host_db::domain(&self.home.join("host"), "swarm")?;
        Ok(db.query_row("SELECT EXISTS(
            SELECT 1 FROM swarm_members m JOIN swarms s USING(swarm_id)
            WHERE m.worktree_request_id=? AND (s.status='closing' OR (s.status='open' AND (m.state NOT IN ('waiting','retired') OR m.active_turn_id IS NOT NULL)))
            UNION ALL
            SELECT 1 FROM swarm_members c JOIN swarms s USING(swarm_id)
            JOIN worktrees w ON w.execution_project_id=c.execution_project_id
            WHERE c.member_id='coordinator' AND w.external_request_id=? AND s.status!='closed'
              AND (s.status='closing' OR c.active_turn_id IS NOT NULL OR EXISTS(
                SELECT 1 FROM swarm_members m WHERE m.swarm_id=c.swarm_id AND m.state IN ('starting','working')))
        )",[request,request],|r|r.get(0))?)
    }

    pub(super) fn swarm_can_retry_setup(&self, key: &str) -> Result<bool> {
        let db = crate::host_db::domain(&self.home.join("host"), "swarm")?;
        Ok(db.query_row("SELECT EXISTS(
            SELECT 1 FROM swarm_members m JOIN swarms s USING(swarm_id)
            JOIN worktrees w ON w.external_request_id=m.worktree_request_id AND w.execution_project_id=m.execution_project_id
            WHERE w.worktree_id=? AND w.setup_state='failed' AND s.status='open'
              AND m.state!='retired' AND m.active_turn_id IS NULL)", [key],|r|r.get(0))?)
    }
}
pub(super) fn start(host: &Rc<Host>) {
    lifecycle::start(host)
}
impl Bus {
    async fn dispatch(
        &self,
        host: &Rc<Host>,
        feed: &Feed,
        method: &str,
        p: &Value,
        caller: Option<&str>,
        default_writer: bool,
    ) -> Result<Value> {
        if method == "swarm.unsubscribe" {
            return Ok(self
                .subscriptions
                .unsubscribe(feed, text(p, "subscriptionId")?));
        }
        if method == "swarm.open" {
            let project = text(p, "logicalProjectId")?;
            let binding = binding_key(host, project)?;
            let c = self.connect(host, project).await?;
            let s = c.inspect(host, text(p, "parentThreadId")?).await?;
            let id = self
                .store
                .create(p, &binding, &self.generation, native::read_only(&s))?;
            if self.store.require_open(&id).is_ok() && self.binding(host, &id, COORD).is_err() {
                let _guard = self.enter(&id)?;
                self.bind(host, &id, COORD).await?;
            }
            return self.snapshot(&id, false);
        }
        let id = text(p, "swarmId")?;
        let project = host.swarm_project(id)?;
        if WRITES.contains(&method) && method != "swarm.close" {
            self.store.require_open(id)?;
        }
        let name = p["memberId"].as_str().unwrap_or(COORD);
        if let Some(files) = p["attachments"].as_array() {
            let m = self.store.active(id, caller.unwrap_or(name))?;
            let execution = m["target"]["executionProjectId"]
                .as_str()
                .unwrap_or(&project);
            let slots = host.slots.borrow();
            let root = &slots
                .get(execution)
                .ok_or_else(|| err(UNAVAILABLE))?
                .registration
                .workspace;
            for f in files {
                payload::file(root, text(f, "fileRef")?)?;
            }
        }
        match method {
            "swarm.read" => self.snapshot(id, p["includeRetired"] == true),
            "swarm.subscribe" => {
                self.subscriptions
                    .subscribe(feed, self.snapshot(id, false)?, &self.generation)
            }
            "swarm.close" => self.close(host, id, p["reason"].as_str(), caller),
            "swarm.update" => {
                ensure!(self.store.0.execute("UPDATE swarms SET title=coalesce(?1,title),brief_md=coalesce(?2,brief_md),plan_json=coalesce(?3,plan_json),meta_revision=meta_revision+1 WHERE swarm_id=?4 AND (?5 IS NULL OR meta_revision=?5)",params![p["title"].as_str(),p["brief"].as_str(),p["plan"].as_str(),id,p["expectedMetaRevision"].as_i64()])?==1,err("REVISION_CONFLICT"));
                self.updated(id)?;
                self.snapshot(id, false)
            }
            "swarm.board.list" => self.store.list(id, p, caller),
            "swarm.board.post" => {
                let resolved = self.resolve_target(id, p)?;
                let result = self.post(id, p, caller)?;
                self.fire(host, id, resolved.as_deref())?;
                Ok(result)
            }
            "swarm.member.spawn" => self.spawn(host, id, p, default_writer).await,
            "swarm.member.send" => {
                self.store.validate_ask(id, p, Some(name))?;
                let mut msg = text(p, "text")?.to_owned();
                for f in p["attachments"].as_array().into_iter().flatten() {
                    msg.push('\n');
                    msg.push_str(text(f, "fileRef")?);
                }
                let reply = self.send(host, id, name, &msg, None).await?;
                if self.store.resolve(id, p, "user")? {
                    self.updated(id)?;
                    self.fire(host, id, Some(name))?;
                }
                Ok(reply)
            }
            "swarm.member.control" => {
                self.store.active(id, name)?;
                match text(p, "action")? {
                    "wake" => {
                        self.send(
                            host,
                            id,
                            name,
                            p["reason"]
                                .as_str()
                                .unwrap_or("Read the Swarm board for updates."),
                            None,
                        )
                        .await?;
                    }
                    "setModel" => {
                        self.set_model(host, id, name, &p["model"]).await?;
                    }
                    action => {
                        ensure!(name != COORD || action != "retire", err("FORBIDDEN"));
                        let _guard = self.enter(id)?;
                        self.stop_member(host, id, name, action == "retire").await?;
                        self.fire(host, id, None)?;
                    }
                }
                self.store.member(id, name)
            }
            "swarm.member.diff" => self.diff(host, id, name, p).await,
            _ => Err(err(INVALID)),
        }
    }
    fn resolve_target(&self, id: &str, p: &Value) -> Result<Option<String>> {
        Ok(self.store.0.query_row("SELECT ask_target_member_id FROM swarm_messages WHERE swarm_id=? AND ask_id=? AND ask_status='open'",params![id,p["resolveAskId"].as_str()],|r|r.get(0)).optional()?)
    }
    async fn diff(&self, host: &Host, id: &str, name: &str, p: &Value) -> Result<Value> {
        let m = self.store.member(id, name)?;
        let project = text(&m["target"], "executionProjectId")?;
        let root = host
            .slots
            .borrow()
            .get(project)
            .ok_or_else(|| err(UNAVAILABLE))?
            .registration
            .workspace
            .clone();
        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "HEAD",
            "--",
        ];
        if let Some(path) = p["path"].as_str() {
            payload::diff_path(&root, path)?;
            args.push(path);
        }
        let (raw, cut) = super::workspace_ops::run_git_diff_bounded(
            &root,
            &args,
            &[],
            8 * 1024 * 1024,
            Duration::from_secs(10),
        )
        .await?;
        let raw = payload::safe_diff(&raw);
        let token = areal_local_service::storage::digest(
            format!("{id}:{name}:{}:{raw}", p["path"]).as_bytes(),
        );
        let offset = if let Some(cursor) = p["cursor"].as_str() {
            let (key, n) = cursor.rsplit_once(':').ok_or_else(|| err(INVALID))?;
            ensure!(key == token, err("TARGET_CHANGED"));
            n.parse().map_err(|_| err(INVALID))?
        } else {
            p["byteOffset"].as_u64().unwrap_or_default() as usize
        };
        let tail = raw.get(offset..).ok_or_else(|| err(INVALID))?;
        let mut len = tail.len().min(512 * 1024);
        loop {
            while !tail.is_char_boundary(len) {
                len -= 1;
            }
            if serde_json::to_vec(&tail[..len])?.len() < RPC_LIMIT - 1024 {
                break;
            }
            len /= 2;
        }
        Ok(compact(
            json!({"token":token,"diff":&tail[..len],"truncated":cut||len<tail.len(),"cursor":(len<tail.len()).then(||format!("{token}:{}",offset+len))}),
        ))
    }
}

pub(super) async fn callback(
    host: &Rc<Host>,
    c: &Rc<CoreSession>,
    method: &str,
    p: &Value,
) -> Result<Value> {
    ensure!(
        method == "item/tool/call" && c.shared_current(host),
        err("FORBIDDEN")
    );
    let b = host.swarm_bus()?;
    let (project, service, generation) = c.swarm_identity();
    ensure!(
        Rc::ptr_eq(c, &b.connection(host, project)?),
        err("FORBIDDEN")
    );
    let (id,name,ro)=b.store.0.query_row("SELECT swarm_id,member_id,read_only FROM current_swarm_members WHERE execution_project_id=? AND service_id=? AND live_generation=? AND thread_id=? AND state NOT IN ('starting','retired') AND json_extract(capabilities_json,'$.hostGeneration')=?",params![project,service,generation,text(p,"threadId")?,p["hostGeneration"].as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?))).optional()?.ok_or_else(||err("FORBIDDEN"))?;
    // 已验证身份。业务拒绝必须作为工具回执交还 Core，断线等不确定结果仍走传输错误。
    let result = run_tool(host, b, &id, &name, ro, p).await;
    ensure!(
        c.shared_current(host) && Rc::ptr_eq(c, &b.connection(host, project)?),
        err(UNAVAILABLE)
    );
    let (success, content) = match result {
        Ok(content) => (true, content),
        Err(e) => {
            let Some(error) = e
                .downcast_ref::<wire::Error>()
                .filter(|e| e.code != UNAVAILABLE)
            else {
                return Err(e);
            };
            (
                false,
                json!({"error":compact(json!({"code":error.code,"message":(error.message == GIT_REQUIRED).then_some(GIT_REQUIRED)}))}),
            )
        }
    };
    Ok(
        json!({"success":success,"contentItems":[{"type":"inputText","text":content.to_string()}],"structuredContent":content}),
    )
}

async fn run_tool(
    host: &Rc<Host>,
    b: &Bus,
    id: &str,
    name: &str,
    ro: bool,
    p: &Value,
) -> Result<Value> {
    let tool = text(p, "tool")?;
    let mut args = p["arguments"].clone();
    let spawn = tool == "swarm_manage" && args["action"] == "spawn";
    let default_writer = spawn && payload::spawn_defaults(&mut args);
    payload::validate(tool, &args)?;
    b.store.require_open(id)?;
    let mut result = if tool == "swarm_wait" {
        b.arm(id, name, &args)?
    } else {
        let rpc = match tool {
            "board_read" => "swarm.board.list",
            "board_post" => "swarm.board.post",
            "swarm_manage" if name == COORD && !ro => {
                let action = args
                    .as_object_mut()
                    .unwrap()
                    .remove("action")
                    .ok_or_else(|| err(INVALID))?;
                match action.as_str() {
                    Some("spawn") => "swarm.member.spawn",
                    Some("update_plan") => "swarm.update",
                    Some("close") => "swarm.close",
                    _ => {
                        args["action"] = if action == "set_model" {
                            json!("setModel")
                        } else {
                            action
                        };
                        "swarm.member.control"
                    }
                }
            }
            _ => return Err(err("FORBIDDEN")),
        };
        args["swarmId"] = json!(id);
        Box::pin(b.dispatch(
            host,
            &Feed::default(),
            rpc,
            &args,
            Some(name),
            default_writer,
        ))
        .await?
    };
    if spawn {
        let target = &result["target"];
        if let Some(request) = target["worktreeRef"].as_str() {
            result["workspace"] = b.store.0.query_row(
                "SELECT worktree_id, branch_name, base_ref, execution_project_id, setup_state
                 FROM worktrees WHERE external_request_id=? AND execution_project_id=?",
                params![request,text(target,"executionProjectId")?], |r| Ok(json!({
                    "workspaceMode":"worktree", "worktreeId":r.get::<_,String>(0)?,
                    "branchName":r.get::<_,String>(1)?, "baseRef":r.get::<_,Option<String>>(2)?,
                    "executionProjectId":r.get::<_,String>(3)?, "setupState":r.get::<_,String>(4)?
                })))?;
        } else if default_writer {
            result["workspace"] =
                json!({"workspaceMode":"inherit","workspaceFallbackReason":"not_a_git_repo"});
        }
    }
    payload::sanitize_and_bound_swarm_payload(result, false)
}

#[cfg(test)]
#[path = "swarm/tests.rs"]
pub(super) mod tests;
