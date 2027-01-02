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

pub(super) fn read_only(s: &Value) -> bool {
    s["configuration"]["readOnly"] == true || s["configuration"]["options"]["readOnly"] == true
}

impl Bus {
    fn delivery_lock(&self, id: &str, name: &str) -> Rc<Mutex<()>> {
        self.deliveries
            .borrow_mut()
            .entry((id.into(), name.into()))
            .or_default()
            .clone()
    }
    fn check_target(&self, host: &Host, id: &str, name: &str, project: &str) -> Result<()> {
        let stored: String = self.store.0.query_row(
            "SELECT store_binding FROM swarm_members WHERE swarm_id=? AND member_id=?",
            [id, name],
            |r| r.get(0),
        )?;
        ensure!(binding_key(host, project)? == stored, err("TARGET_CHANGED"));
        Ok(())
    }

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
    pub fn binding(&self, host: &Host, id: &str, name: &str) -> Result<(Rc<CoreSession>, String)> {
        let m = self.store.active(id, name)?;
        let t = &m["target"];
        let project = text(t, "executionProjectId")?;
        self.check_target(host, id, name, project)?;
        let c = self.connection(host, project)?;
        ensure!(
            t["bound"] == true && t["serviceGeneration"] == c.swarm_identity().2,
            err(UNAVAILABLE)
        );
        Ok((c, text(t, "threadId")?.into()))
    }
    pub async fn bind(&self, host: &Rc<Host>, id: &str, name: &str) -> Result<()> {
        let lock = self.delivery_lock(id, name);
        let _delivery = lock.lock().await;
        self.store.require_open(id)?;
        if self.binding(host, id, name).is_ok() {
            return Ok(());
        }
        let m = self.store.active(id, name)?;
        let t = &m["target"];
        let project = text(t, "executionProjectId")?;
        self.check_target(host, id, name, project)?;
        let thread = text(t, "threadId")?;
        let c = self.connect(host, project).await?;
        let view = c
            .call(
                host,
                "areal/thread/observe",
                json!({"threadId":thread,"mode":"bounded"}),
            )
            .await?;
        ensure!(view["thread"]["id"] == thread, err("THREAD_UNAVAILABLE"));
        if view["thread"]["desktop"]["archived"] == true {
            if name == COORD {
                self.close(host, id, Some("parent archived"), None)?;
            }
            return Err(err("THREAD_UNAVAILABLE"));
        }
        if name == COORD {
            let mut owner = self.parent_owner(id)?;
            if !owner["taskId"].is_string() && view["ownership"]["taskId"].is_string() {
                owner = view["ownership"].clone();
                self.store.0.execute(
                    "UPDATE swarm_members SET capabilities_json=? WHERE swarm_id=? AND member_id=?",
                    params![owner.to_string(), id, name],
                )?;
            }
            if let Some(task_id) = owner["taskId"].as_str() {
                let task = c
                    .call(host, "areal/task/subscribe", json!({"taskId": task_id}))
                    .await?;
                if lifecycle::parent_finished(&owner, &task) {
                    self.close(host, id, Some("parent completed"), None)?;
                    return Err(err("SWARM_CLOSING"));
                }
            }
        }
        self.store.require_open(id)?;
        let s = c.inspect(host, thread).await?;
        let ro = t["readOnly"] == true || read_only(&s);
        // Core 只允许在两轮之间绑定。保留 observe 订阅，完成事件会从同一连接重新检查。
        let key = (id.to_owned(), name.to_owned());
        if let Some(turn) = s["activeTurnId"].as_str() {
            let changed = self.store.0.execute("UPDATE swarm_members SET state='working',active_turn_id=?,service_generation=NULL,blocked_reason=NULL,read_only=? WHERE swarm_id=? AND member_id=? AND state!='retired'",params![turn,ro,id,name])?;
            if changed == 1 {
                self.observing_working
                    .borrow_mut()
                    .insert(key, project.to_owned());
            }
            return self.member_changed(id, name);
        }
        // Observation can be paused. Register only when we actually configure
        // or attach the current connection, and recheck stop admission here.
        let _execution = host.execution()?;
        let _guard = self.enter(id)?;
        self.observing_working.borrow_mut().remove(&key);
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
        let tx = self.store.0.unchecked_transaction()?;
        ensure!(tx.execute("UPDATE swarm_members SET service_id=?,service_generation=?,capabilities_json=json_set(capabilities_json,'$.hostGeneration',?),read_only=?,state='working',blocked_reason=NULL WHERE swarm_id=? AND member_id=? AND state!='retired'",params![service,generation,text(&result,"hostGeneration")?,ro,id,name])?==1,err(UNAVAILABLE));
        tx.execute(
            "UPDATE swarms SET host_generation=? WHERE swarm_id=?",
            params![self.generation, id],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO swarm_bindings VALUES(?,?,?)",
            params![id, name, generation],
        )?;
        tx.commit()?;
        if name == COORD || m["state"] != "starting" {
            self.refresh(host, id, name).await?;
        }
        self.member_changed(id, name)
    }
    pub(super) async fn coordinator_checkout(&self, host: &Host, id: &str) -> Result<Value> {
        let member = self.store.member(id, COORD)?;
        let execution = text(&member["target"], "executionProjectId")?;
        self.check_target(host, id, COORD, execution)?;
        let registration = host
            .slots
            .borrow()
            .get(execution)
            .ok_or_else(|| err(UNAVAILABLE))?
            .registration
            .clone();
        let checkout = areal_engine::Engine::worktree_source(&registration.workspace).await;
        // An unborn branch, corrupt repository or unavailable Git must not silently share a checkout.
        let non_git = checkout.is_err()
            && super::super::workspace_ops::worktree_options(registration.workspace.clone(), None)
                .await?["worktrees"]
                .as_array()
                .is_some_and(Vec::is_empty);
        self.store.require_open(id)?;
        self.check_target(host, id, COORD, execution)?;
        ensure!(
            host.slots
                .borrow()
                .get(execution)
                .is_some_and(|slot| slot.registration == registration),
            err("TARGET_CHANGED")
        );
        if non_git {
            return Err(wire::error("CAPABILITY_UNAVAILABLE", GIT_REQUIRED));
        }
        let (source_root, head) = checkout?;
        Ok(json!({"mode":"worktree","sourceRoot":source_root,"ref":head}))
    }
    pub async fn spawn(
        &self,
        host: &Rc<Host>,
        id: &str,
        p: &Value,
        default_writer: bool,
    ) -> Result<Value> {
        let _guard = self.enter(id)?;
        let name = text(p, "name")?;
        let checkout = if p["workspaceMode"] == "worktree" {
            match self.coordinator_checkout(host, id).await {
                Ok(checkout) => Some(checkout),
                Err(e)
                    if default_writer
                        && e.downcast_ref::<wire::Error>()
                            .is_some_and(|e| e.message == GIT_REQUIRED) =>
                {
                    None
                }
                Err(e) => return Err(e),
            }
        } else {
            None
        };
        let state = self.snapshot(id, false)?;
        ensure!(
            state["members"].as_array().unwrap().len() < 16 && name != "user",
            err(INVALID)
        );
        let logical = text(&state, "logicalProjectId")?;
        let root = if checkout.is_some() {
            self.store
                .0
                .query_row(
                    "SELECT logical_project_id FROM worktrees WHERE execution_project_id=?",
                    [logical],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
        } else {
            None
        };
        let logical = root.as_deref().unwrap_or(logical);
        let mode = if checkout.is_some() {
            "worktree"
        } else {
            "inherit"
        };
        let request = uid();
        let ro = p["readOnly"] == true;
        let changed=self.store.0.execute("INSERT INTO swarm_members(swarm_id,member_id,role,brief_md,logical_project_id,execution_project_id,store_binding,workspace_mode,context_mode,worktree_request_id,read_only,state,desired_model_json,created_at_ms,updated_at_ms) SELECT swarm_id,?,?,?,?,logical_project_id,store_binding,?,?,?,?,'starting',?,?,? FROM swarms WHERE swarm_id=? ON CONFLICT(swarm_id,member_id) DO NOTHING",params![name,text(p,"role")?,text(p,"brief")?,logical,mode,text(p,"contextMode")?,checkout.as_ref().map(|_|&request),ro,p.get("model").map(Value::to_string),now(),now(),id])?;
        ensure!(changed == 1, err("MEMBER_EXISTS"));
        self.member_changed(id, name)?;
        let created = async {
            let args = compact(json!({
                "requestId":request, "options":{"readOnly":ro,"automaticSessionName":false},
                "model":p["model"]
            }));
            let mut setting_up = false;
            let thread = if let Some(mut checkout) = checkout {
                let library = super::super::library_store::read_source(host,"host")?;
                if let Some(env) = library["projects"][logical]["worktreeEnvironments"].as_array().and_then(|envs|envs.first())
                    && !worktree_catalog::platform_script(&env["setup"])?.is_empty() {
                    checkout["environmentId"] = json!(text(env,"id")?);
                }
                let target = worktree_catalog::prepare_thread_target(
                    host,"host",logical,json!({"requestId":request,"worktree":checkout})
                ).await?;
                let project = text(&target,"projectId")?;
                ensure!(project!=logical,err("TARGET_CHANGED"));
                self.store.0.execute(
                    "UPDATE swarm_members SET execution_project_id=?,store_binding=? WHERE swarm_id=? AND member_id=?",
                    params![project,binding_key(host,project)?,id,name],
                )?;
                self.store.require_open(id)?;
                let result = worktree_catalog::bind_thread_target(host,"host",logical,&request,args).await?;
                setting_up = result["state"] == "settingUp";
                text(&result,"threadId")?.to_owned()
            } else {
                let c = self.connect(host,logical).await?;
                self.store.require_open(id)?;
                let result = if p["contextMode"]=="fork" {
                    c.call(host,"areal/thread/fork",json!({
                        "requestId":request,"sourceThreadId":state["parentThreadId"],
                        "anchor":{"turnId":p["forkAnchorTurnId"],"boundary":"after"},
                        "workspaceMode":"sharedCurrent","target":compact(json!({"model":p["model"]}))
                    })).await.map_err(|e| {
                        if e.is::<super::super::schedule_connection::RpcFailure>() {
                            err("FORK_ANCHOR_UNAVAILABLE")
                        } else { e }
                    })?
                } else {
                    c.call(host,"areal/thread/start",args).await?
                };
                text(&result["thread"],"id")?.to_owned()
            };
            self.store.0.execute(
                "UPDATE swarm_members SET thread_id=? WHERE swarm_id=? AND member_id=?",
                params![thread,id,name],
            )?;
            host.changed();
            self.store.require_open(id)?;
            if setting_up {
                self.member_changed(id,name)?;
            } else {
                self.start_member(host,id,name).await?;
            }
            self.store.member(id,name)
        }.await;
        if created.is_err() {
            self.block(id, name, "START_FAILED")?;
        }
        created
    }
    async fn start_member(&self, host: &Rc<Host>, id: &str, name: &str) -> Result<()> {
        let brief=self.store.0.query_row("SELECT role,brief_md FROM swarm_members WHERE swarm_id=? AND member_id=? AND active_turn_id IS NULL AND state='starting'",[id,name],|r|Ok(format!("You are {name} ({}). {}",r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?;
        self.bind(host, id, name).await?;
        self.send(host, id, name, &brief, None).await?;
        Ok(())
    }
    pub async fn send(
        &self,
        host: &Rc<Host>,
        id: &str,
        name: &str,
        body: &str,
        bell: Option<&str>,
    ) -> Result<Value> {
        // 门铃在生成后台任务前就持有同一投递屏障。
        let _guard = bell.is_none().then(|| self.enter(id)).transpose()?;
        let lock = self.delivery_lock(id, name);
        let _delivery = lock.lock().await;
        self.store.require_open(id)?;
        let (core, thread) = self.binding(host, id, name)?;
        let request = uid();
        for attempt in 0..2 {
            let s = core.inspect(host, &thread).await?;
            self.store.require_open(id)?;
            self.store.active(id, name)?;
            // 私聊或新回合可能已接管，甚至已完成。旧门铃不得覆盖后来登记的等待。
            if let Some(wait_id) = bell
                && (s["activeTurnId"].is_string()
                    || self
                        .pending
                        .borrow()
                        .get(&(id.into(), name.into()))
                        .is_none_or(|w| w.wait_id != wait_id))
            {
                return Ok(json!({"memberId":name}));
            }
            // 先取消旧等待。新轮可能在提交回执到达之前就登记下一次等待。
            if bell.is_none() && attempt == 0 {
                self.cancel_wait(id, name)?;
            }
            let config = &s["configuration"];
            let result=core.call(host,"areal/turn/submit",json!({"threadId":thread,"requestId":request,"expectedConfigRevision":config["revision"],"intent":{"type":"message","input":[areal_protocol::Input::text(body)]}})).await;
            match result {
                Ok(r) => {
                    let mut turn = r["turn"]["id"].clone();
                    if let Some(item) = r["queueItemId"].as_str() {
                        self.queued
                            .borrow_mut()
                            .entry((id.into(), name.into()))
                            .or_default()
                            .insert(item.into());
                        // 只移动刚受理的队列项。争用或响应丢失时保留原回执，不重复投递。
                        if s["activeTurnId"].is_string() && self.store.require_open(id).is_ok()
                            && let Ok(receipt)=core.call(host,"areal/queue/steer",json!({
                                "threadId":thread,"requestId":uid(),"queueItemId":item,
                                "expectedRevision":r["queueRevision"],"expectedTurnId":s["activeTurnId"]
                            })).await {
                            turn=receipt["turnId"].clone();
                        }
                    }
                    if self.refresh(host, id, name).await.is_err() {
                        self.block(id, name, UNAVAILABLE)?;
                    }
                    return Ok(compact(
                        json!({"memberId":name,"turnId":turn,"queueItemId":r["queueItemId"]}),
                    ));
                }
                Err(e)
                    if attempt == 0
                        && e.downcast_ref::<super::super::schedule_connection::RpcFailure>()
                            .is_some_and(|f| f.0["message"] == "Conflict") =>
                {
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Err(err(UNAVAILABLE))
    }
    pub async fn set_model(
        &self,
        host: &Rc<Host>,
        id: &str,
        name: &str,
        model: &Value,
    ) -> Result<()> {
        let _guard = self.enter(id)?;
        let lock = self.delivery_lock(id, name);
        let _delivery = lock.lock().await;
        self.refresh_model(host, id, name, Some(model)).await
    }
    pub async fn refresh(&self, host: &Rc<Host>, id: &str, name: &str) -> Result<()> {
        self.refresh_model(host, id, name, None).await
    }
    async fn refresh_model(
        &self,
        host: &Rc<Host>,
        id: &str,
        name: &str,
        requested: Option<&Value>,
    ) -> Result<()> {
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
        let desired = requested.unwrap_or(&old["desiredModel"]);
        if desired.is_object() && *desired != s["configuration"]["model"] {
            if state == "waiting" && self.store.require_open(id).is_ok() {
                core.configure(host, &s, old["target"]["readOnly"] == true, desired)
                    .await
                    .map_err(|e| {
                        if e.is::<super::super::schedule_connection::RpcFailure>() {
                            err(INVALID)
                        } else {
                            e
                        }
                    })?;
                s = core.inspect(host, &thread).await?;
            } else if requested.is_some() {
                // 活跃轮禁止 configure。先向同代 Core 校验可选模型，退轮后再应用。
                let models = core.call(host, "areal/model/list", json!({})).await?;
                ensure!(
                    models["data"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|row| row["available"] != false
                            && row["providerId"] == desired["providerId"]
                            && row["modelId"] == desired["modelId"])),
                    err(INVALID)
                );
            }
        }
        if let Some(model) = requested {
            self.store.require_open(id)?;
            self.store.0.execute("UPDATE swarm_members SET desired_model_json=? WHERE swarm_id=? AND member_id=? AND state!='retired' AND service_generation=?",params![model.to_string(),id,name,core.swarm_identity().2])?;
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
        let lock = self.delivery_lock(id, name);
        let _delivery = lock.lock().await;
        self.cancel_wait(id, name)?;
        let member = self.store.active(id, name)?;
        ensure!(
            member["state"] != "starting" || self.store.require_open(id).is_err(),
            err("MEMBER_STARTING")
        );
        let t = &member["target"];
        if let Some(thread) = t["threadId"].as_str() {
            let project = text(t, "executionProjectId")?;
            self.check_target(host, id, name, project)?;
            let c = self.connect(host, project).await?;
            let q = json!({"threadId":thread});
            let view = c
                .call(
                    host,
                    "areal/thread/observe",
                    json!({"threadId":thread,"mode":"bounded"}),
                )
                .await?;
            ensure!(view["thread"]["id"] == thread, err("THREAD_UNAVAILABLE"));
            let owned = self
                .queued
                .borrow()
                .get(&(id.into(), name.into()))
                .cloned()
                .unwrap_or_default();
            if name != COORD || !owned.is_empty() {
                loop {
                    let queue = c.call(host, "areal/queue/list", q.clone()).await?;
                    let Some(item) = queue["items"].as_array().into_iter().flatten().find(|v| {
                        v["status"] == "pending"
                            && (name != COORD
                                || v["id"].as_str().is_some_and(|k| owned.contains(k)))
                    }) else {
                        break;
                    };
                    c.call(host,"areal/queue/remove",json!({"threadId":thread,"requestId":uid(),"queueItemId":item["id"],"expectedRevision":queue["revision"]})).await?;
                }
            }
            let s = loop {
                // 先订阅再查询，避免漏掉查询期间的完成、断线或强制关闭通知。
                let changed = self.changed.notified();
                let state = c.inspect(host, thread).await?;
                if state["activeTurnId"].is_null()
                    || name != COORD
                    || !self.graceful_close.borrow().contains(id)
                {
                    break state;
                }
                // 订阅可能丢事件，定期复核原连接和轮次，不限制正常总结的时长。
                tokio::select! {
                    _ = changed => {},
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {},
                }
            };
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
                        tokio::select! { _=changed => {}, _=tokio::time::sleep(Duration::from_millis(250))=>{} }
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
                if name == COORD
                    && let Some(task) = self.parent_owner(id)?["taskId"].as_str()
                {
                    let shared = self.store.0.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members WHERE execution_project_id=? AND swarm_id!=? AND state!='retired' AND json_extract(capabilities_json,'$.taskId')=?)",[project,id,task],|r| r.get::<_,bool>(0))?;
                    if !shared {
                        c.call(host, "areal/task/unsubscribe", json!({"taskId":task}))
                            .await?;
                    }
                }
                c.call(
                    host,
                    "areal/subscription/remove",
                    json!({"threadIds":[thread]}),
                )
                .await?;
            }
        }
        if retire {
            self.retire(id, name)?;
            // 保留工作树和改动供审阅。仅停本成员独占且空闲的执行服务，绝不强制终止其他工作。
            if t["worktreeRef"].is_string() && t["executionProjectId"] != t["logicalProjectId"] {
                let project = text(t, "executionProjectId")?;
                self.check_target(host, id, name, project)?;
                if self.tasks(Some(project), None)?.is_empty()
                    && let Some(generation) = host.ready_generation(project)
                {
                    if let Some(c) = self.cores.borrow_mut().remove(project) {
                        c.close();
                    }
                    let receipt = host
                        .stop_project(super::super::Stop {
                            request_id: uid(),
                            expected_generation: host.identity.generation.clone(),
                            strategy: crate::StopStrategy::IfIdle,
                            suppress_scheduling: false,
                            project_id: Some(project.into()),
                            service_generation: Some(generation),
                        })
                        .await?;
                    ensure!(
                        receipt["state"] == "completed" || receipt["state"] == "blocked",
                        err("CLEANUP_PENDING")
                    );
                }
            }
            self.deliveries
                .borrow_mut()
                .remove(&(id.into(), name.into()));
        }
        Ok(())
    }
}

impl Host {
    pub(in crate::server) fn swarm_owns_checkout(
        &self,
        request: &str,
        execution: &str,
    ) -> Result<bool> {
        let db = crate::host_db::domain(&self.home.join("host"), "swarm")?;
        Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM swarm_members WHERE worktree_request_id=? AND execution_project_id=?)",[request,execution],|r| r.get(0))?)
    }
    fn pending_swarm_brief(&self, v: &Value) -> Result<Option<Key>> {
        let b = self.swarm_bus()?;
        Ok(b.store.0.query_row("SELECT m.swarm_id,m.member_id FROM swarm_members m JOIN swarms s USING(swarm_id)
            WHERE m.worktree_request_id=? AND m.execution_project_id=? AND m.thread_id=? AND s.status='open'
            AND m.active_turn_id IS NULL AND (m.state='starting' OR (m.state='blocked' AND m.blocked_reason='SETUP_FAILED'))",
            params![text(v,"requestId")?,text(v,"executionProjectId")?,text(v,"threadId")?],|r|Ok((r.get(0)?,r.get(1)?))).optional()?)
    }
    pub(in crate::server) fn fail_swarm_setup(self: &Rc<Self>, v: &Value) -> Result<()> {
        if let Some((id, name)) = self.pending_swarm_brief(v)? {
            let bus = self.swarm_bus()?;
            bus.block(&id, &name, "SETUP_FAILED")?;
            bus.fire(self, &id, None)?;
        }
        Ok(())
    }
    pub(in crate::server) async fn release_swarm_brief(self: &Rc<Self>, v: &Value) -> Result<()> {
        let Some((id, name)) = self.pending_swarm_brief(v)? else {
            return Ok(());
        };
        let b = self.swarm_bus()?;
        let _guard = b.enter(&id)?;
        b.store.0.execute("UPDATE swarm_members SET state='starting',blocked_reason=NULL WHERE swarm_id=? AND member_id=?",[&id,&name])?;
        if let Err(error) = b.start_member(self, &id, &name).await {
            b.block(&id, &name, "START_UNCONFIRMED")?;
            let _ = b.fire(self, &id, None);
            return Err(error);
        }
        Ok(())
    }
}
