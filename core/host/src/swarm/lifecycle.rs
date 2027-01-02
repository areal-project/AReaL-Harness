use super::*;

pub(super) struct Delivery(Rc<Live>, String);
impl Drop for Delivery {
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
pub(super) fn parent_finished(owner: &Value, task: &Value) -> bool {
    owner["taskId"].is_string()
        && task["id"] == owner["taskId"]
        && (task["cancelled"] == true
            || task["runs"].as_array().is_some_and(|runs| {
                runs.iter().any(|run| {
                    run["id"].is_string()
                        && run["id"] == owner["runId"]
                        && matches!(run["status"].as_str(), Some("completed" | "cancelled"))
                })
            }))
}
impl Bus {
    pub fn parent_owner(&self, id: &str) -> Result<Value> {
        let raw: String = self.store.0.query_row(
            "SELECT capabilities_json FROM swarm_members WHERE swarm_id=? AND member_id=?",
            [id, COORD],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    }
    pub(super) fn enter(&self, id: &str) -> Result<Delivery> {
        self.store.require_open(id)?;
        *self.active.borrow_mut().entry(id.into()).or_default() += 1;
        Ok(Delivery(self.live.clone(), id.into()))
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
        self.observing_working.borrow_mut().remove(&key);
        self.interactions.borrow_mut().remove(&key);
        self.queued.borrow_mut().remove(&key);
        self.refreshing.borrow_mut().remove(&key);
        self.member_changed(id, name)?;
        self.updated(id)?;
        Ok(())
    }
    pub fn close(
        &self,
        host: &Rc<Host>,
        id: &str,
        reason: Option<&str>,
        caller: Option<&str>,
    ) -> Result<Value> {
        let tx = self.store.0.unchecked_transaction()?;
        let changed=tx.execute("UPDATE swarms SET status='closing',close_reason=?,updated_at_ms=? WHERE swarm_id=? AND status='open'",params![reason,now(),id])?;
        tx.execute("UPDATE swarm_waits SET status='cancelled',updated_at_ms=? WHERE swarm_id=? AND status='armed'",params![now(),id])?;
        tx.commit()?;
        self.pending.borrow_mut().retain(|(s, _), _| s != id);
        self.timer.notify_one();
        // 仅发起关闭的协调者可保留当前轮。外部关闭和恢复随时能接管清理。
        if caller != Some(COORD) {
            if self.graceful_close.borrow_mut().remove(id) {
                self.changed.notify_waiters();
            }
        } else if changed == 1 {
            self.graceful_close.borrow_mut().insert(id.into());
        }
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
                    for attempt in 0..3 {
                        if bus.drain(&host, &id).await.is_ok() {
                            break;
                        }
                        eprintln!("Swarm cleanup pending");
                        if attempt == 2
                            || !bus
                                .store
                                .0
                                .query_row(
                                    "SELECT status='closing' FROM swarms WHERE swarm_id=?",
                                    [&id],
                                    |r| r.get(0),
                                )
                                .unwrap_or(false)
                        {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(250 << attempt)).await;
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
        let mut pending = false;
        let mut members: Vec<_> = members["members"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .collect();
        members.sort_by_key(|m| m["memberId"] == COORD);
        for m in members {
            pending |= self
                .stop_member(host, id, text(m, "memberId")?, true)
                .await
                .is_err();
        }
        ensure!(!pending, err("CLEANUP_PENDING"));
        self.store.0.execute("UPDATE swarms SET status='closed',closed_at_ms=? WHERE swarm_id=? AND status='closing'",params![now(),id])?;
        self.graceful_close.borrow_mut().remove(id);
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
        if project.is_none() {
            let closing = self
                .store
                .0
                .prepare("SELECT swarm_id FROM swarms WHERE status='closing'")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in closing {
                self.close(host, &id, None, None)?;
            }
        }
        for (id, name, status) in self.tasks(project, None)? {
            if status == "closing" {
                self.close(host, &id, None, None)?;
                continue;
            }
            if self.store.require_open(&id).is_err() {
                continue;
            }
            let member = self.store.member(&id, &name)?;
            // Opening the catalog must not activate a historical project. Its
            // normal shared-connection callback will rebind it when ready.
            let execution = text(&member["target"], "executionProjectId")?;
            if host.admission().is_err() || host.ready_generation(execution).is_none() {
                continue;
            }
            let starting = member["state"] == "starting";
            if member["blockedReason"] == "SETUP_FAILED"
                || (starting && name != COORD && project.is_some())
            {
                continue;
            }
            if starting && name != COORD {
                self.block(&id, &name, "START_UNCONFIRMED")?;
            } else if self.bind(host, &id, &name).await.is_err() && host.admission().is_ok() {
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
    if let Err(error) = host.swarm_bus() {
        eprintln!("Swarm database unavailable: {error}");
        return;
    }
    let recovery = host.clone();
    tokio::task::spawn_local(async move {
        if recovery
            .gateway
            .swarm
            .get()
            .unwrap()
            .recover(&recovery, None)
            .await
            .is_err()
        {
            eprintln!("Swarm recovery incomplete");
        }
    });
    let host = host.clone();
    tokio::task::spawn_local(async move {
        host.gateway.swarm.get().unwrap().deadlines(&host).await;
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
    for (id, name, _) in bus.tasks(Some(project), None).unwrap_or_default() {
        let observed = bus
            .observing_working
            .borrow_mut()
            .remove(&(id.clone(), name.clone()))
            .is_some();
        if bus.store.0.execute(
            "UPDATE swarm_members SET state='blocked',blocked_reason='CORE_UNAVAILABLE',service_generation=NULL
             WHERE swarm_id=?1 AND member_id=?2 AND state!='retired' AND blocked_reason IS NOT 'SETUP_FAILED'
             AND (?3 OR EXISTS(SELECT 1 FROM current_swarm_members WHERE swarm_id=?1 AND member_id=?2 AND live_generation IS NOT NULL))",
            params![id,name,observed]).is_ok_and(|n| n == 1) {
            if name == COORD {
                bus.graceful_close.borrow_mut().remove(&id);
            }
            let _=bus.member_changed(&id,&name);
        }
    }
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
        if method == "areal/task/updated" {
            if name == COORD
                && bus
                    .parent_owner(&id)
                    .is_ok_and(|owner| parent_finished(&owner, &p["task"]))
            {
                let _ = bus.close(host, &id, Some("parent completed"), None);
            }
            continue;
        }
        if method == "areal/thread/archived" && name == COORD && p["threadId"].is_string() {
            let _ = bus.close(host, &id, Some("parent archived"), None);
            continue;
        }
        if status != "open" {
            continue;
        }
        if method == "turn/started" {
            let _ = bus.cancel_wait(&id, &name);
        }
        let retry_binding = method == "turn/completed"
            || method == "areal/subscription/lagged"
            || p["code"] == "SUBSCRIPTION_LAGGED";
        let host = host.clone();
        let c = c.clone();
        tokio::task::spawn_local(async move {
            let Ok(bus) = host.swarm_bus() else { return };
            let project = c.swarm_identity().0;
            let current = || {
                bus.connection(&host, project)
                    .is_ok_and(|live| Rc::ptr_eq(&live, &c))
            };
            if !current() || bus.store.require_open(&id).is_err() {
                return;
            }
            let result = if bus.binding(&host, &id, &name).is_ok() {
                bus.refresh(&host, &id, &name).await
            } else if retry_binding
                && bus
                    .store
                    .active(&id, &name)
                    .is_ok_and(|m| m["state"] != "starting" && m["blockedReason"] != "SETUP_FAILED")
            {
                let Ok(_guard) = bus.enter(&id) else { return };
                bus.bind(&host, &id, &name).await
            } else {
                return;
            };
            if result.is_err() && current() && bus.store.require_open(&id).is_ok() {
                let _ = bus.block(&id, &name, UNAVAILABLE);
            }
        });
    }
}
