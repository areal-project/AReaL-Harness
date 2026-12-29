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
