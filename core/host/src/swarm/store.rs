use super::*;
use anyhow::Context;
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
    let bound =
        state != "starting" && state != "retired" && field(row, "live_generation")?.is_string();
    let read_only = row.get::<_, bool>("read_only")?;
    let target = compact(
        json!({"bound":bound,"logicalProjectId":field(row,"logical_project_id")?,"executionProjectId":field(row,"execution_project_id")?,"threadId":field(row,"thread_id")?,"serviceGeneration":field(row,"live_generation")?,"readOnly":read_only,"writable":bound && !read_only,"retiredReadable":row.get::<_,bool>("retired_readable")?,"worktreeRef":field(row,"worktree_request_id")?,"capabilities":{"supportsLoadSession":false,"supportsResume":true,"supportsFork":true,"supportsConfigOptions":true,"supportsMcpHttp":false,"telemetryNullable":true}}),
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
        let db = crate::host_db::domain(path, "swarm")?;
        db.prepare("SELECT swarm_id FROM swarms LIMIT 0")
            .context("swarm Degraded")?;
        // Connection-local membership starts empty on every boot. Historical
        // service IDs alone grant neither tool authority nor delivery rights.
        db.execute_batch(
            "CREATE TEMP TABLE swarm_bindings(
            swarm_id TEXT, member_id TEXT, service_generation TEXT NOT NULL,
            PRIMARY KEY(swarm_id,member_id));
            CREATE TEMP VIEW current_swarm_members AS
              SELECT m.*, b.service_generation AS live_generation
              FROM swarm_members m LEFT JOIN swarm_bindings b
              USING(swarm_id,member_id,service_generation);",
        )?;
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
                "SELECT * FROM current_swarm_members WHERE swarm_id=? AND member_id=?",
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
        let mut members=self.0.prepare("SELECT * FROM current_swarm_members WHERE swarm_id=? AND (state!='retired' OR ?) ORDER BY state='retired',created_at_ms LIMIT 33")?.query_map(params![id,retired],member)?.collect::<rusqlite::Result<Vec<_>>>()?;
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
