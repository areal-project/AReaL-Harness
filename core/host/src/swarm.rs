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

mod native {
    use super::super::{session_commands, worktree_catalog};
    use super::*;
    use tokio::time::timeout;

    #[async_trait::async_trait(?Send)]
    pub(super) trait MemberRuntimeAdapter {
        async fn call(&self, host: &Host, method: &str, p: Value) -> Result<Value>;
        async fn inspect(&self, host: &Host, thread: &str) -> Result<Value> {
            self.call(host, "areal/thread/inspect", json!({"threadId":thread}))
                .await
        }
        async fn configure(&self, host: &Host, s: &Value, ro: bool, model: &Value) -> Result<()> {
            let mut options = s["configuration"]["options"].clone();
            if ro {
                options["readOnly"] = json!(true)
            }
            self.call(host,"areal/thread/configure",compact(json!({"threadId":s["threadId"],"requestId":uid(),"expectedRevision":s["configuration"]["revision"],"options":options,"model":model}))).await?;
            Ok(())
        }
    }
    #[async_trait::async_trait(?Send)]
    impl MemberRuntimeAdapter for CoreSession {
        async fn call(&self, host: &Host, method: &str, p: Value) -> Result<Value> {
            ensure!(self.shared_current(host), err(UNAVAILABLE));
            let result = self.request(method, p).await?;
            ensure!(self.shared_current(host), err(UNAVAILABLE));
            Ok(result)
        }
    }

    impl Bus {
        pub fn connection(&self, host: &Host, project: &str) -> Result<Rc<CoreSession>> {
            self.cores
                .borrow()
                .get(project)
                .filter(|s| s.shared_current(host))
                .cloned()
                .ok_or_else(|| err(UNAVAILABLE))
        }
        pub async fn connect(&self, host: &Rc<Host>, project: &str) -> Result<Rc<CoreSession>> {
            if let Ok(c) = self.connection(host, project) {
                return Ok(c);
            }
            let _guard = self.connecting.lock().await;
            if let Ok(c) = self.connection(host, project) {
                return Ok(c);
            }
            session_commands::ensure_project(host, project).await?;
            let c = CoreSession::for_swarm(host, project).await?;
            ensure!(c.shared_current(host), err(UNAVAILABLE));
            if let Some(old) = self.cores.borrow_mut().insert(project.into(), c.clone()) {
                old.close();
            }
            Ok(c)
        }
        pub fn binding(
            &self,
            host: &Host,
            id: &str,
            name: &str,
        ) -> Result<(Rc<CoreSession>, String)> {
            let m = self.store.active(id, name)?;
            let t = &m["target"];
            let c = self.connection(host, text(t, "executionProjectId")?)?;
            ensure!(
                t["bound"] == true && t["serviceGeneration"] == c.swarm_identity().2,
                err(UNAVAILABLE)
            );
            Ok((c, text(t, "threadId")?.into()))
        }
        pub async fn bind(&self, host: &Rc<Host>, id: &str, name: &str) -> Result<()> {
            let m = self.store.active(id, name)?;
            let t = &m["target"];
            let project = text(t, "executionProjectId")?;
            let thread = text(t, "threadId")?;
            let c = self.connect(host, project).await?;
            let view = c
                .call(
                    host,
                    "areal/thread/observe",
                    json!({"threadId":thread,"mode":"bounded"}),
                )
                .await?;
            ensure!(
                view["thread"]["id"] == thread && view["thread"]["desktop"]["archived"] != true,
                err("THREAD_UNAVAILABLE")
            );
            let s = c.inspect(host, thread).await?;
            let ro = t["readOnly"] == true || s["configuration"]["options"]["readOnly"] == true;
            if ro && s["configuration"]["options"]["readOnly"] != true {
                c.configure(host, &s, true, &Value::Null).await?;
            }
            let manager = name == COORD && !ro;
            let result = c
                .call(
                    host,
                    "areal/thread/swarm/attach",
                    json!({"threadId":thread,"tools":payload::tools(manager)}),
                )
                .await?;
            let (_, service, generation) = c.swarm_identity();
            ensure!(self.store.0.execute("UPDATE swarm_members SET service_id=?,service_generation=?,capabilities_json=?,read_only=?,state='working',blocked_reason=NULL WHERE swarm_id=? AND member_id=? AND state!='retired'",params![service,generation,json!({"hostGeneration":result["hostGeneration"]}).to_string(),ro,id,name])?==1,err(UNAVAILABLE));
            self.refresh(host, id, name).await?;
            self.member_changed(id, name)
        }
        pub async fn spawn(&self, host: &Rc<Host>, id: &str, p: &Value) -> Result<Value> {
            let _guard = self.enter(id)?;
            let name = text(p, "name")?;
            let state = self.snapshot(id, false)?;
            ensure!(
                state["members"].as_array().unwrap().len() < 16 && name != "user",
                err(INVALID)
            );
            let logical = text(&state, "logicalProjectId")?;
            let worktree = p["workspaceMode"] == "worktree";
            let request = uid();
            let ro = p["readOnly"] == true;
            let changed=self.store.0.execute("INSERT INTO swarm_members(swarm_id,member_id,role,brief_md,logical_project_id,execution_project_id,store_binding,workspace_mode,context_mode,worktree_request_id,read_only,state,desired_model_json,created_at_ms,updated_at_ms) SELECT swarm_id,?,?,?,logical_project_id,logical_project_id,store_binding,?,?,?,?,'starting',?,?,? FROM swarms WHERE swarm_id=? ON CONFLICT(swarm_id,member_id) DO NOTHING",params![name,text(p,"role")?,text(p,"brief")?,text(p,"workspaceMode")?,text(p,"contextMode")?,worktree.then_some(&request),ro,p.get("model").map(Value::to_string),now(),now(),id])?;
            ensure!(changed == 1, err("MEMBER_EXISTS"));
            self.member_changed(id, name)?;
            let created=async {
                let mut project=logical.to_owned();
                let args=compact(json!({"requestId":request,"options":{"readOnly":ro,"automaticSessionName":false},"model":p["model"]}));
                let thread=if worktree {
                    let target=worktree_catalog::prepare_thread_target(host,"host",logical,json!({"requestId":request,"worktree":{"mode":"worktree"}})).await?;
                    project=text(&target,"projectId")?.into();
                    self.store.require_open(id)?;
                    let result=worktree_catalog::bind_thread_target(host,"host",logical,&request,args).await?;text(&result,"threadId")?.to_owned()
                }else{
                    let c=self.connect(host,logical).await?;
                    let result=if p["contextMode"]=="fork"{
                        c.call(host,"areal/thread/fork",json!({"requestId":request,"sourceThreadId":state["parentThreadId"],"anchor":{"turnId":p["forkAnchorTurnId"],"boundary":"after"},"workspaceMode":"sharedCurrent","target":{"model":p["model"]}})).await.map_err(|e|if e.is::<super::super::schedule_connection::RpcFailure>(){err("FORK_ANCHOR_UNAVAILABLE")}else{e})?
                    }else{c.call(host,"areal/thread/start",args).await?};text(&result["thread"],"id")?.to_owned()
                };
                self.store.0.execute("UPDATE swarm_members SET execution_project_id=?,thread_id=?,store_binding=? WHERE swarm_id=? AND member_id=?",params![project,thread,binding_key(host,&project)?,id,name])?;
                self.bind(host,id,name).await?;
                let brief=format!("You are {name} ({}). {}",text(p,"role")?,text(p,"brief")?);
                self.send(host,id,name,&brief,false).await?;self.store.member(id,name)
            }.await;
            if created.is_err() {
                self.block(id, name, "START_FAILED")?;
            }
            created
        }
        pub async fn send(
            &self,
            host: &Rc<Host>,
            id: &str,
            name: &str,
            body: &str,
            bell: bool,
        ) -> Result<Value> {
            let _guard = self.enter(id)?;
            let (core, thread) = self.binding(host, id, name)?;
            let request = uid();
            for attempt in 0..2 {
                let s = core.inspect(host, &thread).await?;
                self.store.require_open(id)?;
                self.store.active(id, name)?;
                if bell && s["activeTurnId"].is_string() {
                    self.pending
                        .borrow_mut()
                        .insert((id.into(), name.into()), "pending".into());
                    return Ok(json!({"memberId":name}));
                }
                let config = &s["configuration"];
                let result=core.call(host,"areal/turn/submit",json!({"threadId":thread,"requestId":request,"expectedConfigRevision":config["revision"],"intent":{"type":"message","input":[areal_protocol::Input::text(body)]}})).await;
                match result {
                    Ok(r) => {
                        self.cancel_wait(id, name)?;
                        if let Some(item) = r["queueItemId"].as_str() {
                            self.queued
                                .borrow_mut()
                                .entry((id.into(), name.into()))
                                .or_default()
                                .insert(item.into());
                        }
                        self.refresh(host, id, name).await?;
                        return Ok(compact(
                            json!({"memberId":name,"turnId":r["turn"]["id"],"queueItemId":r["queueItemId"]}),
                        ));
                    }
                    Err(e)
                        if attempt == 0
                            && e.downcast_ref::<super::super::schedule_connection::RpcFailure>(
                            )
                            .is_some_and(|f| f.0["message"] == "Conflict") =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e),
                }
            }
            Err(err(UNAVAILABLE))
        }
        pub async fn refresh(&self, host: &Rc<Host>, id: &str, name: &str) -> Result<()> {
            let key = (id.to_owned(), name.to_owned());
            let lock = self
                .refreshing
                .borrow_mut()
                .entry(key.clone())
                .or_default()
                .clone();
            let _lock = lock.lock().await;
            let (core, thread) = self.binding(host, id, name)?;
            let q = json!({"threadId":thread});
            let mut s = core.inspect(host, &thread).await?;
            let interactions = core.call(host, "areal/interaction/list", q).await?;
            let pending:Vec<_>=interactions["data"].as_array().into_iter().flatten().filter(|v|v["status"]=="pending").map(|v|json!({"source":"core_interaction","memberId":name,"interactionId":v["requestId"],"summary":"Permission or input required"})).collect();
            let state = if !pending.is_empty() {
                "blocked"
            } else if s["activeTurnId"].is_string() || s["hasLiveManagedProcesses"] != false {
                "working"
            } else {
                "waiting"
            };
            let old = self.store.active(id, name)?;
            if state == "waiting"
                && old["desiredModel"].is_object()
                && old["desiredModel"] != s["configuration"]["model"]
                && self.store.require_open(id).is_ok()
            {
                core.configure(
                    host,
                    &s,
                    old["target"]["readOnly"] == true,
                    &old["desiredModel"],
                )
                .await?;
                s = core.inspect(host, &thread).await?;
            }
            let changed = self
                .interactions
                .borrow()
                .get(&key)
                .is_none_or(|items| *items != pending);
            self.interactions.borrow_mut().insert(key, pending);
            self.store.0.execute("UPDATE swarm_members SET state=?,blocked_reason=?,active_turn_id=?,effective_model_json=?,updated_at_ms=? WHERE swarm_id=? AND member_id=? AND state!='retired' AND service_generation=?",params![state,(state=="blocked").then_some("permission_pending"),s["activeTurnId"].as_str(),s["configuration"]["model"].as_object().map(|v|json!(v).to_string()),now(),id,name,core.swarm_identity().2])?;
            if old != self.store.member(id, name)? {
                self.member_changed(id, name)?;
            }
            if changed {
                self.updated(id)?;
            }
            self.fire(host, id, None)
        }
        pub async fn stop_member(
            &self,
            host: &Rc<Host>,
            id: &str,
            name: &str,
            retire: bool,
        ) -> Result<()> {
            self.cancel_wait(id, name)?;
            let member = self.store.active(id, name)?;
            let t = &member["target"];
            if let Some(thread) = t["threadId"].as_str() {
                let project = text(t, "executionProjectId")?;
                let c = self.connect(host, project).await?;
                let q = json!({"threadId":thread});
                let owned = self
                    .queued
                    .borrow()
                    .get(&(id.into(), name.into()))
                    .cloned()
                    .unwrap_or_default();
                if name != COORD || !owned.is_empty() {
                    loop {
                        let queue = c.call(host, "areal/queue/list", q.clone()).await?;
                        let Some(item) =
                            queue["items"].as_array().into_iter().flatten().find(|v| {
                                v["status"] == "pending"
                                    && (name != COORD
                                        || v["id"].as_str().is_some_and(|k| owned.contains(k)))
                            })
                        else {
                            break;
                        };
                        c.call(host,"areal/queue/remove",json!({"threadId":thread,"requestId":uid(),"queueItemId":item["id"],"expectedRevision":queue["revision"]})).await?;
                    }
                }
                let s = c.inspect(host, thread).await?;
                if let Some(turn) = s["activeTurnId"].as_str() {
                    c.call(
                        host,
                        "turn/interrupt",
                        json!({"threadId":thread,"turnId":turn}),
                    )
                    .await?;
                    timeout(Duration::from_secs(15), async {
                        loop {
                            let changed = self.changed.notified();
                            tokio::pin!(changed);
                            changed.as_mut().enable();
                            if c.inspect(host, thread).await?["activeTurnId"].is_null() {
                                return Ok::<(), anyhow::Error>(());
                            }
                            changed.await;
                        }
                    })
                    .await??;
                }
                if retire {
                    if name != COORD {
                        c.call(host, "areal/thread/closeResources", q.clone())
                            .await?;
                        ensure!(
                            c.inspect(host, thread).await?["hasLiveManagedProcesses"] == false,
                            err("CLEANUP_PENDING")
                        );
                    }
                    if t["serviceGeneration"] == c.swarm_identity().2 {
                        c.call(host, "areal/thread/swarm/detach", q).await?;
                    }
                }
            }
            if retire {
                self.retire(id, name)?;
            }
            Ok(())
        }
    }
}

mod waits {
    use super::*;

    impl Bus {
        fn matches(&self, id: &str, who: &str, condition: &str, targets: &Value) -> Result<bool> {
            if condition == "window_ms" {
                return Ok(false);
            }
            if condition == "mentions" {
                return Ok(self.store.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members m JOIN swarm_messages b USING(swarm_id),json_each(b.mentions_json) j WHERE m.swarm_id=?1 AND m.member_id=?2 AND b.board_seq>m.last_read_seq AND j.value=?2 AND (?3='[]' OR b.sender_id IN (SELECT value FROM json_each(?3))))",params![id,who,targets.to_string()],|r|r.get(0))?);
            }
            let snapshot = self.snapshot(id, true)?;
            let mut done = true;
            for m in snapshot["members"].as_array().unwrap() {
                let name = &m["memberId"];
                if name == who
                    || targets
                        .as_array()
                        .is_some_and(|a| !a.is_empty() && !a.contains(name))
                {
                    continue;
                }
                if m["state"] == "blocked"
                    || snapshot["openAsks"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|a| a["targetMemberId"] == *name || a["memberId"] == *name)
                {
                    return Ok(true);
                }
                done &= m["state"] == "waiting" || m["state"] == "retired";
            }
            Ok(condition == "all_done" && done)
        }
        pub fn arm(&self, id: &str, name: &str, p: &Value) -> Result<Value> {
            let tx = self.store.0.unchecked_transaction()?;
            self.store.require_open(id)?;
            let condition = text(p, "condition")?;
            let targets = array(p, "targets");
            for target in targets.as_array().unwrap() {
                self.store
                    .member(id, target.as_str().ok_or_else(|| err(INVALID))?)?;
            }
            let satisfied = self.matches(id, name, condition, &targets)?;
            tx.execute("UPDATE swarm_waits SET status='replaced',updated_at_ms=? WHERE swarm_id=? AND waiter_member_id=? AND status='armed'",params![now(),id,name])?;
            let wait = uid();
            let timeout = p["timeoutMs"].as_i64();
            ensure!(
                p.get("timeoutMs").is_none() || timeout.is_some_and(|t| t <= 86_400_000),
                err(INVALID)
            );
            if !satisfied {
                tx.execute("INSERT INTO swarm_waits(wait_id,swarm_id,waiter_member_id,condition_kind,targets_json,timeout_ms,deadline_at_ms,status,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,'armed',?,?)",params![wait,id,name,condition,targets.to_string(),timeout,timeout.map(|t|now()+t),now(),now()])?;
            }
            tx.commit()?;
            self.timer.notify_one();
            self.pending.borrow_mut().remove(&(id.into(), name.into()));
            Ok(if satisfied {
                json!({"status":"satisfied"})
            } else {
                json!({"status":"armed","waitId":wait})
            })
        }
        pub fn cancel_wait(&self, id: &str, name: &str) -> Result<()> {
            self.store.0.execute("UPDATE swarm_waits SET status='cancelled',updated_at_ms=? WHERE swarm_id=? AND waiter_member_id=? AND status='armed'",params![now(),id,name])?;
            self.pending.borrow_mut().remove(&(id.into(), name.into()));
            self.timer.notify_one();
            Ok(())
        }
        pub fn fire(&self, host: &Rc<Host>, id: &str, resolved: Option<&str>) -> Result<()> {
            if self.store.require_open(id).is_err() {
                return Ok(());
            }
            let mut query=self.store.0.prepare("SELECT wait_id,waiter_member_id,condition_kind,targets_json,deadline_at_ms FROM swarm_waits WHERE swarm_id=? AND status='armed'")?;
            let waits = query
                .query_map([id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (wait, name, kind, targets, deadline) in waits {
                let reason = if deadline.is_some_and(|t| t <= now()) {
                    "timeout"
                } else if resolved == Some(&name) {
                    "ask_resolved"
                } else if self.matches(id, &name, &kind, &serde_json::from_str(&targets)?)? {
                    &kind
                } else {
                    continue;
                };
                if self.store.0.execute("UPDATE swarm_waits SET status='fired',fired_reason=?,updated_at_ms=? WHERE wait_id=? AND status='armed'",params![reason,now(),wait])?==1 {
                    self.pending.borrow_mut().insert((id.into(),name.clone()),reason.into());
                }
            }
            let ready = self
                .pending
                .borrow()
                .keys()
                .filter(|(sid, _)| sid == id)
                .cloned()
                .collect::<Vec<_>>();
            for key in ready {
                let member = self.store.active(id, &key.1)?;
                if member["state"] != "waiting" {
                    continue;
                }
                let Some(reason) = self.pending.borrow_mut().remove(&key) else {
                    continue;
                };
                let host = host.clone();
                tokio::task::spawn_local(async move {
                    let (id, name) = key;
                    if let Ok(bus) = host.swarm_bus()
                        && let Ok(s) = bus.snapshot(&id, false)
                    {
                        let msg = format!(
                            "Swarm {reason}. Read board through sequence {} and check the team state.",
                            s["boardSeq"]
                        );
                        if bus.send(&host, &id, &name, &msg, true).await.is_err() {
                            let _ = bus.block(&id, &name, "WAKE_UNCONFIRMED");
                        }
                    }
                });
            }
            Ok(())
        }
        pub async fn deadlines(&self, host: &Rc<Host>) -> Result<()> {
            loop {
                let next = self.store.0.query_row(
                    "SELECT min(deadline_at_ms) FROM swarm_waits WHERE status='armed'",
                    [],
                    |r| r.get::<_, Option<i64>>(0),
                )?;
                if let Some(at) = next {
                    tokio::select! {_ = self.timer.notified()=>continue, _=tokio::time::sleep(Duration::from_millis((at-now()).max(0) as u64))=>{}}
                    let ids=self.store.0.prepare("SELECT DISTINCT swarm_id FROM swarm_waits WHERE status='armed' AND deadline_at_ms<=?")?.query_map([now()],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    for id in ids {
                        self.fire(host, &id, None)?;
                    }
                } else {
                    self.timer.notified().await;
                }
            }
        }
    }
}

mod lifecycle {
    use super::*;

    pub(super) struct Delivery<'a>(&'a Bus, String);
    impl Drop for Delivery<'_> {
        fn drop(&mut self) {
            let mut active = self.0.active.borrow_mut();
            if let Some(n) = active.get_mut(&self.1) {
                *n -= 1;
                if *n == 0 {
                    active.remove(&self.1);
                    self.0.changed.notify_waiters();
                }
            }
        }
    }
    impl Bus {
        pub(super) fn enter(&self, id: &str) -> Result<Delivery<'_>> {
            self.store.require_open(id)?;
            *self.active.borrow_mut().entry(id.into()).or_default() += 1;
            Ok(Delivery(self, id.into()))
        }
        pub fn block(&self, id: &str, name: &str, reason: &str) -> Result<()> {
            if self.store.0.execute("UPDATE swarm_members SET state='blocked',blocked_reason=? WHERE swarm_id=? AND member_id=? AND state!='retired'",[reason,id,name])?==1{self.member_changed(id,name)?;}
            Ok(())
        }
        pub fn retire(&self, id: &str, name: &str) -> Result<()> {
            let tx = self.store.0.unchecked_transaction()?;
            tx.execute("UPDATE swarm_members SET state='retired',blocked_reason=NULL,retired_at_ms=?,active_turn_id=NULL WHERE swarm_id=? AND member_id=?",params![now(),id,name])?;
            tx.execute("UPDATE swarm_messages SET ask_status='cancelled',updated_at_ms=?1 WHERE swarm_id=?2 AND ask_status='open' AND ((sender_kind='member' AND sender_id=?3) OR ask_target_member_id=?3)",params![now(),id,name])?;
            self.cancel_wait(id, name)?;
            tx.commit()?;
            let key = (id.into(), name.into());
            self.interactions.borrow_mut().remove(&key);
            self.queued.borrow_mut().remove(&key);
            self.refreshing.borrow_mut().remove(&key);
            self.member_changed(id, name)?;
            self.updated(id)?;
            Ok(())
        }
        pub fn close(&self, host: &Rc<Host>, id: &str, reason: Option<&str>) -> Result<Value> {
            let tx = self.store.0.unchecked_transaction()?;
            let changed=tx.execute("UPDATE swarms SET status='closing',close_reason=?,updated_at_ms=? WHERE swarm_id=? AND status='open'",params![reason,now(),id])?;
            tx.execute("UPDATE swarm_waits SET status='cancelled',updated_at_ms=? WHERE swarm_id=? AND status='armed'",params![now(),id])?;
            tx.commit()?;
            self.pending.borrow_mut().retain(|(s, _), _| s != id);
            self.timer.notify_one();
            if changed == 1 {
                self.updated(id)?;
            }
            let status = self.snapshot(id, false)?["status"].clone();
            if status == "closing" && self.closing.borrow_mut().insert(id.into()) {
                let host = host.clone();
                let id = id.to_owned();
                tokio::task::spawn_local(async move {
                    tokio::task::yield_now().await;
                    if let Ok(bus) = host.swarm_bus() {
                        if bus.drain(&host, &id).await.is_err() {
                            eprintln!("Swarm cleanup pending");
                        }
                        bus.closing.borrow_mut().remove(&id);
                    }
                });
            }
            Ok(json!({"swarmId":id,"status":status}))
        }
        async fn drain(&self, host: &Rc<Host>, id: &str) -> Result<()> {
            while self.active.borrow().contains_key(id) {
                self.changed.notified().await;
            }
            let members = self.snapshot(id, false)?;
            for m in members["members"].as_array().unwrap().iter().rev() {
                self.stop_member(host, id, text(m, "memberId")?, true)
                    .await?;
            }
            self.store.0.execute("UPDATE swarms SET status='closed',closed_at_ms=? WHERE swarm_id=? AND status='closing'",params![now(),id])?;
            self.updated(id)?;
            let used = self
                .store
                .0
                .prepare(
                    "SELECT DISTINCT execution_project_id FROM swarm_members WHERE state!='retired'",
                )?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<BTreeSet<_>>>()?;
            self.cores.borrow_mut().retain(|project, c| {
                if used.contains(project) {
                    true
                } else {
                    c.close();
                    false
                }
            });
            Ok(())
        }
        pub fn tasks(
            &self,
            project: Option<&str>,
            thread: Option<&str>,
        ) -> Result<Vec<(String, String, String)>> {
            Ok(self.store.0.prepare("SELECT swarm_id,member_id,status FROM swarm_members JOIN swarms USING(swarm_id) WHERE state!='retired' AND (?1 IS NULL OR execution_project_id=?1) AND (?2 IS NULL OR thread_id=?2)")?.query_map(params![project,thread],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?.collect::<rusqlite::Result<_>>()?)
        }
        pub async fn recover(&self, host: &Rc<Host>, project: Option<&str>) -> Result<()> {
            for (id, name, status) in self.tasks(project, None)? {
                if status == "closing" {
                    self.close(host, &id, None)?;
                    continue;
                }
                if self.store.require_open(&id).is_err() {
                    continue;
                }
                let _guard = self.enter(&id)?;
                if self.bind(host, &id, &name).await.is_err() {
                    self.block(&id, &name, "CORE_UNAVAILABLE")?;
                }
            }
            Ok(())
        }
    }
    pub(super) fn start(host: &Rc<Host>) {
        if !host.gateway.negotiate_swarm(true) {
            return;
        }
        let host = host.clone();
        tokio::task::spawn_local(async move {
            if let Ok(bus) = host.swarm_bus() {
                if bus.recover(&host, None).await.is_err() {
                    eprintln!("Swarm recovery incomplete");
                }
                if bus.deadlines(&host).await.is_err() {
                    eprintln!("Swarm wait service unavailable");
                }
            }
        });
    }
    pub(in crate::server) fn disconnected(host: &Rc<Host>, c: &Rc<CoreSession>) {
        let Some(bus) = host.gateway.swarm.get() else {
            return;
        };
        let project = c.swarm_identity().0;
        if !bus
            .cores
            .borrow()
            .get(project)
            .is_some_and(|v| Rc::ptr_eq(v, c))
        {
            return;
        }
        bus.cores.borrow_mut().remove(project);
        let _=bus.store.0.execute("UPDATE swarm_members SET state='blocked',blocked_reason='CORE_UNAVAILABLE',service_generation=NULL WHERE execution_project_id=? AND state!='retired'",[project]);
        bus.changed.notify_waiters();
        if host.admission().is_ok() && host.ready_generation(project).is_some() {
            rebind(host, project);
        }
    }
    pub(in crate::server) fn rebind(host: &Rc<Host>, project: &str) {
        if let Some(bus) = host.gateway.swarm.get()
            && !bus.cores.borrow().contains_key(project)
            && bus.tasks(Some(project), None).is_ok_and(|v| !v.is_empty())
        {
            let host = host.clone();
            let project = project.to_owned();
            tokio::task::spawn_local(async move {
                if let Ok(bus) = host.swarm_bus()
                    && bus.connection(&host, &project).is_err()
                {
                    let _ = bus.recover(&host, Some(&project)).await;
                }
            });
        }
    }
    pub(in crate::server) fn invalidate(host: &Rc<Host>, c: &Rc<CoreSession>, event: &Value) {
        let Some(bus) = host.gateway.swarm.get() else {
            return;
        };
        let project = c.swarm_identity().0;
        if !bus
            .cores
            .borrow()
            .get(project)
            .is_some_and(|v| Rc::ptr_eq(v, c))
            || !c.shared_current(host)
        {
            return;
        }
        let method = event["method"].as_str().unwrap_or_default();
        let p = &event["params"];
        if !matches!(
            method,
            "turn/started"
                | "turn/completed"
                | "areal/process/updated"
                | "areal/thread/configured"
                | "areal/thread/archived"
                | "areal/interaction/requested"
                | "areal/interaction/resolved"
                | "areal/task/updated"
                | "areal/subscription/lagged"
        ) && p["code"] != "SUBSCRIPTION_LAGGED"
        {
            return;
        }
        bus.changed.notify_waiters();
        for (id, name, status) in bus
            .tasks(Some(project), p["threadId"].as_str())
            .unwrap_or_default()
        {
            if status != "open" {
                continue;
            }
            if name == COORD
                && (method == "areal/thread/archived"
                    || (method == "areal/task/updated"
                        && matches!(
                            p["task"]["status"].as_str(),
                            Some("completed" | "cancelled")
                        )))
            {
                let _ = bus.close(host, &id, Some("parent completed"));
                continue;
            }
            if method == "turn/started" {
                let _ = bus.cancel_wait(&id, &name);
            }
            let host = host.clone();
            let c = c.clone();
            tokio::task::spawn_local(async move {
                if let Ok(bus) = host.swarm_bus()
                    && c.shared_current(&host)
                    && bus.binding(&host, &id, &name).is_ok()
                    && bus.refresh(&host, &id, &name).await.is_err()
                    && c.shared_current(&host)
                {
                    let _ = bus.block(&id, &name, UNAVAILABLE);
                }
            });
        }
    }
}

#[cfg(test)]
#[path = "swarm/tests.rs"]
mod tests;
