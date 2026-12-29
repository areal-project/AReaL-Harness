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

#[path = "swarm/lifecycle.rs"]
mod lifecycle;
#[path = "swarm/native.rs"]
mod native;

#[path = "swarm/waits.rs"]
mod waits;
pub(super) use events::Feed;
pub(super) use lifecycle::{disconnected, invalidate, rebind};
use native::MemberRuntimeAdapter;
use store::{Store, now, uid};
const COORD: &str = "coordinator";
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
    refreshing: RefCell<BTreeMap<Key, Rc<Mutex<()>>>>,
    active: RefCell<BTreeMap<String, usize>>,
    closing: RefCell<BTreeSet<String>>,
    queued: RefCell<BTreeMap<Key, BTreeSet<String>>>,
    interactions: RefCell<BTreeMap<Key, Vec<Value>>>,
    pending: RefCell<BTreeMap<Key, String>>,
    timer: Notify,
    changed: Notify,
    subscriptions: events::Subscriptions,
}
pub(super) struct Bus {
    store: Store,
    generation: String,
    live: Live,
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
        let store = Store::open(&self.home.join("host/swarm.db"))?;
        store.0.execute(
            "UPDATE swarms SET host_generation=? WHERE status!='closed'",
            [&self.identity.generation],
        )?;
        store.0.execute(
            "UPDATE swarm_members SET service_generation=NULL WHERE state!='retired'",
            [],
        )?;
        Ok(self.gateway.swarm.get_or_init(|| Bus {
            store,
            generation: self.identity.generation.clone(),
            live: Live::default(),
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
        if WRITES.contains(&method) {
            self.admission()?;
        }
        let bus = self.swarm_bus()?;
        let result = Box::pin(bus.dispatch(self, feed, method, p, None)).await?;
        payload::sanitize_and_bound_swarm_payload(result, false)
    }
    pub(super) fn swarm_demand(&self, project: Option<&str>) -> Result<bool> {
        let Some(b) = self.gateway.swarm.get() else {
            return Ok(false);
        };
        if !b.active.borrow().is_empty() || !b.pending.borrow().is_empty() {
            return Ok(true);
        }
        Ok(b.store.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members m JOIN swarms s USING(swarm_id) WHERE (?1 IS NULL OR m.execution_project_id=?1) AND m.state!='retired' AND (m.state IN ('working','starting') OR s.status='closing' OR EXISTS(SELECT 1 FROM swarm_waits w WHERE w.swarm_id=m.swarm_id AND w.waiter_member_id=m.member_id AND status='armed' AND deadline_at_ms IS NOT NULL)))",[project],|r|r.get(0))?)
    }
    pub(super) fn swarm_guard(
        &self,
        project: &str,
        thread: &str,
        options: Option<&Value>,
    ) -> Result<()> {
        let Some(b) = self.gateway.swarm.get() else {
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
    pub(super) fn swarm_protects(&self, request: &str) -> Result<bool> {
        let Some(b) = self.gateway.swarm.get() else {
            return Ok(false);
        };
        Ok(b.store.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members JOIN swarms USING(swarm_id) WHERE worktree_request_id=? AND status!='closed')",[request],|r|r.get(0))?)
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
            let id = self.store.create(
                p,
                &binding,
                &self.generation,
                s["configuration"]["options"]["readOnly"] == true,
            )?;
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
            "swarm.close" => self.close(host, id, p["reason"].as_str()),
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
            "swarm.member.spawn" => self.spawn(host, id, p).await,
            "swarm.member.send" => {
                self.store.validate_ask(id, p, Some(name))?;
                let mut msg = text(p, "text")?.to_owned();
                for f in p["attachments"].as_array().into_iter().flatten() {
                    msg.push('\n');
                    msg.push_str(text(f, "fileRef")?);
                }
                let reply = self.send(host, id, name, &msg, false).await?;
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
                            false,
                        )
                        .await?;
                    }
                    "setModel" => {
                        self.store.0.execute("UPDATE swarm_members SET desired_model_json=? WHERE swarm_id=? AND member_id=?",params![p["model"].to_string(),id,name])?;
                        self.member_changed(id, name)?;
                        self.refresh(host, id, name).await?;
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
            "HEAD",
            "--",
        ];
        if let Some(path) = p["path"].as_str() {
            payload::file(&root, path)?;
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
    let (id,name,ro)=b.store.0.query_row("SELECT swarm_id,member_id,read_only FROM swarm_members WHERE execution_project_id=? AND service_id=? AND service_generation=? AND thread_id=? AND state NOT IN ('starting','retired') AND json_extract(capabilities_json,'$.hostGeneration')=?",params![project,service,generation,text(p,"threadId")?,p["hostGeneration"].as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?))).optional()?.ok_or_else(||err("FORBIDDEN"))?;
    let tool = text(p, "tool")?;
    let mut args = p["arguments"].clone();
    payload::validate(tool, &args)?;
    b.store.require_open(&id)?;
    let result = if tool == "swarm_wait" {
        b.arm(&id, &name, &args)?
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
        Box::pin(b.dispatch(host, &Feed::default(), rpc, &args, Some(&name))).await?
    };
    let result = payload::sanitize_and_bound_swarm_payload(result, false)?;
    Ok(
        json!({"success":true,"contentItems":[{"type":"inputText","text":result.to_string()}],"structuredContent":result}),
    )
}

mod events {
    use super::*;
    use std::{collections::VecDeque, rc::Weak};
    use tokio::sync::Notify;

    #[derive(Default, Clone)]
    pub(in crate::server) struct Feed(Rc<Queue>);
    #[derive(Default)]
    struct Queue {
        events: RefCell<VecDeque<Value>>,
        ready: Notify,
    }
    #[derive(Default)]
    pub(super) struct Subscriptions(RefCell<BTreeMap<String, (String, Weak<Queue>)>>);

    impl Feed {
        pub(in crate::server) async fn next(&self) -> Value {
            loop {
                if let Some(event) = self.0.events.borrow_mut().pop_front() {
                    return json!({"method":event["event"],"params":event});
                }
                self.0.ready.notified().await;
            }
        }
    }
    impl Subscriptions {
        pub fn subscribe(&self, feed: &Feed, snapshot: Value, generation: &str) -> Result<Value> {
            let mut list = self.0.borrow_mut();
            list.retain(|_, (_, w)| w.strong_count() > 0);
            let weak = Rc::downgrade(&feed.0);
            ensure!(
                list.values().filter(|(_, w)| w.ptr_eq(&weak)).count() < 16,
                err("CAPACITY_EXCEEDED")
            );
            let sub = uid();
            list.insert(sub.clone(), (text(&snapshot, "swarmId")?.into(), weak));
            Ok(
                json!({"subscriptionId":sub,"hostGeneration":generation,"baselineEventSeq":snapshot["eventSeq"],"snapshot":snapshot}),
            )
        }
        pub fn unsubscribe(&self, feed: &Feed, sub: &str) -> Value {
            let mut list = self.0.borrow_mut();
            if list
                .get(sub)
                .is_some_and(|(_, w)| w.ptr_eq(&Rc::downgrade(&feed.0)))
            {
                list.remove(sub);
                feed.0
                    .events
                    .borrow_mut()
                    .retain(|v| v["subscriptionId"] != sub);
            }
            json!({"closed":true})
        }
        pub fn send(&self, event: Value) -> Result<()> {
            let mut list = self.0.borrow_mut();
            list.retain(|_, (_, w)| w.strong_count() > 0);
            for (sub, (id, weak)) in list.iter() {
                if event["swarmId"] != *id {
                    continue;
                }
                let Some(queue) = weak.upgrade() else {
                    continue;
                };
                let mut items = queue.events.borrow_mut();
                let mut next = event.clone();
                next["subscriptionId"] = json!(sub);
                if items.iter().filter(|v| v["subscriptionId"] == *sub).count() >= 16 {
                    items.retain(|v| v["subscriptionId"] != *sub);
                    next = json!({"event":event["event"],"hostGeneration":event["hostGeneration"],"swarmId":id,"subscriptionId":sub,"eventSeq":event["eventSeq"],"resyncRequired":true,"latestEventSeq":event["eventSeq"]});
                }
                items.push_back(payload::sanitize_and_bound_swarm_payload(next, true)?);
                queue.ready.notify_one();
            }
            Ok(())
        }
    }
    impl Bus {
        pub fn emit(&self, id: &str, mut event: Value) -> Result<i64> {
            let seq=self.store.0.query_row("UPDATE swarms SET event_seq=event_seq+1,updated_at_ms=? WHERE swarm_id=? RETURNING event_seq",params![now(),id],|r|r.get::<_,i64>(0))?;
            event["eventSeq"] = json!(seq);
            event["swarmId"] = json!(id);
            event["hostGeneration"] = json!(self.generation);
            self.subscriptions.send(event)?;
            Ok(seq)
        }
        pub fn updated(&self, id: &str) -> Result<i64> {
            let state = self.snapshot(id, false)?;
            self.emit(id,json!({"event":"swarm.updated","status":state["status"],"metaRevision":state["metaRevision"],"plan":state["plan"],"openAsks":state["openAsks"]}))
        }
        pub fn member_changed(&self, id: &str, name: &str) -> Result<()> {
            let mut m = self.store.member(id, name)?;
            let obj = m.as_object_mut().unwrap();
            obj.remove("role");
            obj.remove("runtimeKind");
            m["event"] = json!("swarm.member.stateChanged");
            self.emit(id, m)?;
            Ok(())
        }
        pub fn snapshot(&self, id: &str, retired: bool) -> Result<Value> {
            let mut state = self.store.snapshot(id, retired)?;
            let mut asks = vec![];
            for ((sid, _), pending) in self.interactions.borrow().iter() {
                if sid == id {
                    asks.extend(pending.iter().cloned());
                }
            }
            let board = state["openAsks"].as_array_mut().unwrap();
            board.extend(asks);
            if board.len() > 64 {
                board.truncate(64);
                state["truncated"] = json!(true);
            }
            Ok(state)
        }
        pub fn post(&self, id: &str, p: &Value, caller: Option<&str>) -> Result<Value> {
            let (board, seq) = if let Some(m) = self.store.post(id, p, caller)? {
                let mut delta = json!({});
                if m["ask"].is_object() {
                    let mut ask = m["ask"].clone();
                    ask.as_object_mut().unwrap().remove("status");
                    ask["source"] = json!("board_ask");
                    delta["added"] = json!([ask]);
                }
                if let Some(a) = p.get("resolveAskId") {
                    delta["removedAskIds"] = json!([a]);
                }
                let seq=self.emit(id,json!({"event":"swarm.board.posted","boardSeq":m["boardSeq"],"message":m,"openAsksDelta":delta}))?;
                (m["boardSeq"].clone(), seq)
            } else {
                (
                    self.snapshot(id, false)?["boardSeq"].clone(),
                    self.updated(id)?,
                )
            };
            Ok(json!({"eventSeq":seq,"boardSeq":board}))
        }
    }
}

mod payload {
    use super::*;
    use std::{path::Path, sync::LazyLock};
    static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/swarm.json"))).unwrap()
    });
    static VALIDATORS: LazyLock<BTreeMap<String, jsonschema::Validator>> = LazyLock::new(|| {
        SCHEMA
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, s)| {
                (
                    name.clone(),
                    jsonschema::validator_for(s).expect("valid Swarm schema"),
                )
            })
            .collect()
    });

    pub(super) fn tools(manager: bool) -> Value {
        // Core 的离线正则引擎不接受前瞻。真实文件路径在 Host 解析后再检查一次。
        fn portable(node: &mut Value) {
            match node {
                Value::Object(map) => {
                    if map
                        .get("pattern")
                        .and_then(Value::as_str)
                        .is_some_and(|p| p.contains("(?!"))
                    {
                        map.remove("pattern");
                    }
                    for child in map.values_mut() {
                        portable(child)
                    }
                }
                Value::Array(items) => {
                    for item in items {
                        portable(item)
                    }
                }
                _ => {}
            }
        }
        Value::Array(SCHEMA["SwarmToolsV1"]["oneOf"].as_array().unwrap().iter().filter_map(|item|{
            let name=item["properties"]["name"]["const"].as_str()?;
            let description=match name {
                "board_post"=>"Post a short shared finding or explicit human ask. Use only safe relative file references.",
                "board_read"=>"Read the shared board in sequence, starting at sinceSeq (inclusive).",
                "swarm_wait"=>"Park until the selected condition or timeout. Call last in the batch.",
                "swarm_manage" if manager=>include_str!("../../../skills/native-swarm/SKILL.md"),
                _=>return None,
            };
            let mut schema=item["properties"]["arguments"].clone();portable(&mut schema);
            schema["type"]=json!("object");Some(json!({"name":name,"description":description,"inputSchema":schema}))
        }).collect())
    }
    pub(super) fn validate(method: &str, p: &Value) -> Result<()> {
        if p.get("runtimeKind").is_some_and(|v| v != "areal-native") {
            return Err(err("CAPABILITY_UNAVAILABLE"));
        }
        let mut key = String::new();
        for part in method.split('.') {
            let mut chars = part.chars();
            key.extend(chars.next().into_iter().flat_map(char::to_uppercase));
            key.push_str(chars.as_str());
        }
        key.push_str("Params");
        let valid = if registered(method) {
            VALIDATORS.get(&key).is_some_and(|v| v.is_valid(p))
        } else {
            VALIDATORS["SwarmToolsV1"].is_valid(&json!({"name":method,"arguments":p}))
        };
        ensure!(valid, err(INVALID));
        for (key, limit) in [
            ("text", 8192),
            ("topic", 64),
            ("brief", 8192),
            ("plan", 32768),
            ("title", 512),
            ("role", 256),
            ("name", 128),
            ("reason", 512),
        ] {
            ensure!(
                p[key].as_str().is_none_or(|s| s.len() <= limit),
                err(INVALID)
            );
        }
        ensure!(
            p["ask"]["summary"].as_str().is_none_or(|s| s.len() <= 280)
                && array(p, "mentions")
                    .as_array()
                    .is_some_and(|a| a.len() <= 32
                        && a.iter().all(|v| v.as_str().is_some_and(|s| s.len() <= 128)))
                && serde_json::to_vec(&p["attachments"])?.len() <= 4096,
            err(INVALID)
        );
        for key in ["modelId", "providerId"] {
            ensure!(
                p["model"][key].as_str().is_none_or(|s| s.len() <= 256),
                err(INVALID)
            );
        }
        Ok(())
    }
    fn sensitive(s: &str) -> bool {
        let name = s.to_ascii_lowercase();
        name == ".git"
            || name.starts_with(".env")
            || name.contains("credential")
            || name.contains("secret")
            || name.starts_with("id_rsa")
            || name.starts_with("id_ed25519")
            || matches!(
                name.as_str(),
                ".netrc" | ".npmrc" | ".ssh" | ".aws" | "auth.json" | ".gitconfig"
            )
            || name.ends_with(".key")
            || name.ends_with(".pem")
    }
    pub(super) fn file(root: &Path, path: &str) -> Result<()> {
        ensure!(
            !path.starts_with('~')
                && !path.contains([':', '\\', '\0'])
                && path
                    .split('/')
                    .all(|s| !matches!(s, "" | "." | "..") && !sensitive(s)),
            err(INVALID)
        );
        let base = root.canonicalize().map_err(|_| err(INVALID))?;
        let real = base.join(path).canonicalize().map_err(|_| err(INVALID))?;
        ensure!(
            real.is_file()
                && real
                    .strip_prefix(&base)
                    .is_ok_and(|r| r.iter().all(|s| !sensitive(&s.to_string_lossy()))),
            err(INVALID)
        );
        Ok(())
    }
    fn scrub(value: &mut Value) {
        match value {
            Value::String(s) => {
                let lower = s.to_ascii_lowercase();
                if [
                    "bearer ",
                    "authorization:",
                    "api_key=",
                    "apikey=",
                    "password=",
                    "token=",
                    "private key-----",
                    "ghp_",
                    "github_pat_",
                ]
                .iter()
                .any(|k| lower.contains(k))
                    || s.split([' ', '\n', '\t', '"', '\'', '=', '(', ':'])
                        .any(|w| {
                            w.starts_with('/')
                                || w.starts_with("~/")
                                || w.starts_with("sk-")
                                || w.contains(":\\")
                        })
                {
                    *s = "[redacted]".into();
                }
            }
            Value::Array(a) => a.iter_mut().for_each(scrub),
            Value::Object(o) => o.values_mut().for_each(scrub),
            _ => {}
        }
    }
    pub(super) fn sanitize_and_bound_swarm_payload(mut value: Value, event: bool) -> Result<Value> {
        scrub(&mut value);
        if event && serde_json::to_vec(&value)?.len() > 128 * 1024 - 256 {
            value = json!({"event":value["event"],"subscriptionId":value["subscriptionId"],"swarmId":value["swarmId"],"hostGeneration":value["hostGeneration"],"eventSeq":value["eventSeq"],"resyncRequired":true,"latestEventSeq":value["eventSeq"]});
        }
        ensure!(
            serde_json::to_vec(&value)?.len() <= RPC_LIMIT - 512,
            err("PAYLOAD_TOO_LARGE")
        );
        Ok(value)
    }
}

mod store {
    use super::*;
    use rusqlite::{Connection, OptionalExtension, params};
    use std::path::Path;

    pub(super) struct Store(pub Connection);

    pub(super) fn now() -> i64 {
        chrono::Utc::now().timestamp_millis()
    }

    pub(super) fn uid() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn field(row: &rusqlite::Row<'_>, key: &str) -> rusqlite::Result<Value> {
        Ok(row
            .get::<_, Option<String>>(key)?
            .map_or(Value::Null, Value::String))
    }
    fn parsed(row: &rusqlite::Row<'_>, key: &str) -> rusqlite::Result<Value> {
        let Some(raw) = row.get::<_, Option<String>>(key)? else {
            return Ok(Value::Null);
        };
        serde_json::from_str(&raw).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
    }
    fn member(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
        let state = field(row, "state")?;
        let bound = state != "starting"
            && state != "retired"
            && field(row, "service_generation")?.is_string();
        let read_only = row.get::<_, bool>("read_only")?;
        let target = compact(
            json!({"bound":bound,"logicalProjectId":field(row,"logical_project_id")?,"executionProjectId":field(row,"execution_project_id")?,"threadId":field(row,"thread_id")?,"serviceGeneration":field(row,"service_generation")?,"readOnly":read_only,"writable":bound && !read_only,"retiredReadable":row.get::<_,bool>("retired_readable")?,"worktreeRef":field(row,"worktree_request_id")?,"capabilities":{"supportsLoadSession":false,"supportsResume":true,"supportsFork":true,"supportsConfigOptions":true,"supportsMcpHttp":false,"telemetryNullable":true}}),
        );
        Ok(compact(
            json!({"memberId":field(row,"member_id")?,"state":state,"blockedReason":field(row,"blocked_reason")?,"target":target,"effectiveModel":parsed(row,"effective_model_json")?,"desiredModel":parsed(row,"desired_model_json")?,"role":field(row,"role")?,"runtimeKind":"areal-native"}),
        ))
    }
    fn ask(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
        Ok(
            json!({"askId":field(row,"ask_id")?,"kind":field(row,"ask_kind")?,"targetMemberId":field(row,"ask_target_member_id")?,"summary":field(row,"ask_summary")?}),
        )
    }
    fn message(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
        let mut result = json!({"boardSeq":row.get::<_,i64>("board_seq")?,"senderKind":field(row,"sender_kind")?,"senderId":field(row,"sender_id")?,"topic":field(row,"topic")?,"text":field(row,"text_utf8")?,"mentions":parsed(row,"mentions_json")?,"attachments":parsed(row,"attachments_json")?,"createdAtMs":row.get::<_,i64>("created_at_ms")?});
        if field(row, "ask_id")?.is_string() {
            result["ask"] = ask(row)?;
            result["ask"]["status"] = field(row, "ask_status")?;
        }
        Ok(result)
    }
    impl Store {
        pub fn open(path: &Path) -> Result<Self> {
            let db = Connection::open(path)?;
            db.execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
            )?;
            if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? == 0 {
                let tx = db.unchecked_transaction()?;
                tx.execute_batch(include_str!("swarm/schema.sql"))?;
                tx.execute_batch("PRAGMA user_version=1")?;
                tx.commit()?;
            }
            Ok(Self(db))
        }
        pub fn create(
            &self,
            p: &Value,
            binding: &str,
            generation: &str,
            read_only: bool,
        ) -> Result<String> {
            let project = text(p, "logicalProjectId")?;
            let parent = text(p, "parentThreadId")?;
            let tx = self.0.unchecked_transaction()?;
            let last=tx.query_row("SELECT swarm_id, status, swarm_generation FROM swarms WHERE logical_project_id=? AND store_binding=? AND parent_thread_id=? ORDER BY swarm_generation DESC LIMIT 1",params![project,binding,parent],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?))).optional()?;
            let mut next = 1;
            if let Some((id, status, n)) = last {
                if status != "closed" {
                    return Ok(id);
                }
                ensure!(p["reopenNewGeneration"] == true, err("SWARM_CLOSED"));
                next = n + 1;
            }
            let id = uid();
            tx.execute("INSERT INTO swarms(swarm_id,swarm_generation,logical_project_id,store_binding,parent_thread_id,title,status,brief_md,plan_json,host_generation,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?)",params![id,next,project,binding,parent,p["title"].as_str().unwrap_or("Swarm"),p["brief"].as_str().unwrap_or_default(),p["plan"].as_str().unwrap_or_default(),generation,now(),now()])?;
            tx.execute("INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,thread_id,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms) VALUES(?,'coordinator','coordinator',?,?,?,?,'inherit','fresh',?,'starting',?,?)",params![id,project,project,binding,parent,read_only,now(),now()])?;
            tx.commit()?;
            Ok(id)
        }
        pub fn require_open(&self, id: &str) -> Result<()> {
            let status = self
                .0
                .query_row("SELECT status FROM swarms WHERE swarm_id=?", [id], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
                .ok_or_else(|| err("SWARM_NOT_FOUND"))?;
            ensure!(status == "open", err("SWARM_CLOSING"));
            Ok(())
        }
        pub fn member(&self, id: &str, name: &str) -> Result<Value> {
            self.0
                .query_row(
                    "SELECT * FROM swarm_members WHERE swarm_id=? AND member_id=?",
                    [id, name],
                    member,
                )
                .optional()?
                .ok_or_else(|| err("MEMBER_NOT_FOUND"))
        }
        pub fn active(&self, id: &str, name: &str) -> Result<Value> {
            let m = self.member(id, name)?;
            ensure!(m["state"] != "retired", err("MEMBER_RETIRED"));
            Ok(m)
        }
        pub fn snapshot(&self, id: &str, retired: bool) -> Result<Value> {
            let mut result=self.0.query_row("SELECT * FROM swarms WHERE swarm_id=?",[id],|r|Ok(json!({"swarmId":id,"swarmGeneration":r.get::<_,i64>("swarm_generation")?,"logicalProjectId":field(r,"logical_project_id")?,"parentThreadId":field(r,"parent_thread_id")?,"title":field(r,"title")?,"status":field(r,"status")?,"brief":field(r,"brief_md")?,"plan":field(r,"plan_json")?,"eventSeq":r.get::<_,i64>("event_seq")?,"boardSeq":r.get::<_,i64>("board_seq")?,"metaRevision":r.get::<_,i64>("meta_revision")?}))).optional()?.ok_or_else(||err("SWARM_NOT_FOUND"))?;
            let mut members=self.0.prepare("SELECT * FROM swarm_members WHERE swarm_id=? AND (state!='retired' OR ?) ORDER BY state='retired',created_at_ms LIMIT 33")?.query_map(params![id,retired],member)?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut asks=self.0.prepare("SELECT * FROM swarm_messages WHERE swarm_id=? AND ask_status='open' ORDER BY board_seq LIMIT 65")?.query_map([id],|r|{let mut a=ask(r)?;a["source"]=json!("board_ask");Ok(a)})?.collect::<rusqlite::Result<Vec<_>>>()?;
            result["truncated"] = json!(members.len() > 32 || asks.len() > 64);
            members.truncate(32);
            asks.truncate(64);
            result["members"] = Value::Array(members);
            result["openAsks"] = Value::Array(asks);
            Ok(result)
        }
        pub fn validate_ask(&self, id: &str, p: &Value, target: Option<&str>) -> Result<()> {
            if let Some(a) = p["resolveAskId"].as_str() {
                ensure!(a.starts_with("ask-"), err("FORBIDDEN_APPROVAL_BYPASS"));
                let ok=self.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_messages WHERE swarm_id=? AND ask_id=? AND ask_status='open' AND (?3 IS NULL OR ask_target_member_id=?3))",params![id,a,target],|r|r.get::<_,bool>(0))?;
                ensure!(ok, err("ASK_NOT_OPEN"));
            }
            Ok(())
        }
        pub fn resolve(&self, id: &str, p: &Value, by: &str) -> Result<bool> {
            Ok(self.0.execute("UPDATE swarm_messages SET ask_status='resolved',ask_resolved_by=?,updated_at_ms=? WHERE swarm_id=? AND ask_id=? AND ask_status='open'",params![by,now(),id,p["resolveAskId"].as_str()])?==1)
        }
        pub fn post(&self, id: &str, p: &Value, caller: Option<&str>) -> Result<Option<Value>> {
            let tx = self.0.unchecked_transaction()?;
            self.require_open(id)?;
            self.validate_ask(id, p, None)?;
            let sender = caller.unwrap_or("user");
            self.resolve(id, p, sender)?;
            let Some(body) = p["text"].as_str() else {
                tx.commit()?;
                return Ok(None);
            };
            let a = &p["ask"];
            let ask_id = if a.is_object() {
                self.active(id, text(a, "targetMemberId")?)?;
                Some(format!("ask-{}", uid()))
            } else {
                None
            };
            let seq=tx.query_row("UPDATE swarms SET board_seq=board_seq+1,updated_at_ms=? WHERE swarm_id=? RETURNING board_seq",params![now(),id],|r|r.get::<_,i64>(0))?;
            tx.execute("INSERT INTO swarm_messages(swarm_id,board_seq,topic,sender_kind,sender_id,text_utf8,attachments_json,mentions_json,ask_id,ask_kind,ask_status,ask_target_member_id,ask_summary,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", params![id,seq,p["topic"].as_str().unwrap_or("main"),if caller.is_some(){"member"}else{"user"},sender,body,array(p,"attachments").to_string(),array(p,"mentions").to_string(),ask_id,a["kind"].as_str(),ask_id.as_ref().map(|_|"open"),a["targetMemberId"].as_str(),a["summary"].as_str(),now(),now()])?;
            let msg = tx.query_row(
                "SELECT * FROM swarm_messages WHERE swarm_id=? AND board_seq=?",
                params![id, seq],
                message,
            )?;
            tx.commit()?;
            Ok(Some(msg))
        }
        pub fn list(&self, id: &str, p: &Value, caller: Option<&str>) -> Result<Value> {
            let since = match p["cursor"].as_str() {
                Some(s) => s.parse::<i64>().map_err(|_| err(INVALID))?,
                None => p["sinceSeq"].as_i64().unwrap_or_default(),
            };
            let limit = p["limit"].as_u64().unwrap_or(32).min(100) as usize;
            let mut query=self.0.prepare("SELECT * FROM swarm_messages WHERE swarm_id=?1 AND board_seq>=?2 AND (?3 IS NULL OR topic=?3) AND (?4 IS NULL OR sender_id=?4) ORDER BY board_seq LIMIT ?5")?;
            let mut page = vec![];
            let mut bytes = 0;
            let mut cursor = None;
            for row in query.query_map(
                params![
                    id,
                    since,
                    p["topic"].as_str(),
                    p["sender"].as_str(),
                    limit as i64 + 1
                ],
                message,
            )? {
                let msg = row?;
                bytes += serde_json::to_vec(&msg)?.len() + 1;
                if bytes > RPC_LIMIT - 1024 || page.len() >= limit {
                    cursor = Some(msg["boardSeq"].to_string());
                    break;
                }
                page.push(msg);
            }
            if let (Some(name), Some(last)) = (caller, page.last())
                && p.get("sender").is_none()
                && p.get("topic").is_none()
            {
                self.0.execute("UPDATE swarm_members SET last_read_seq=?1 WHERE swarm_id=?2 AND member_id=?3 AND (last_read_seq+1=?4 OR (last_read_seq=0 AND ?4=0))",params![last["boardSeq"].as_i64(),id,name,since])?;
            }
            Ok(compact(
                json!({"messages":page,"truncated":cursor.is_some(),"cursor":cursor}),
            ))
        }
    }
}
