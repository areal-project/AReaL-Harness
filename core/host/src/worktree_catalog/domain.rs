//! Authenticated Host operations. All identifiers arriving via the router use
//! its canonical project. Mutations never accept a filesystem path or script.
use super::*;
use crate::domains::{
    DomainExecutionContext, DomainHandlerError as Error, schema::DomainSurface, worktree::*,
};
use crate::server::{library_store, session_commands};
use areal_engine::Engine;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{Connection, params};
use std::path::PathBuf;

fn open(host: &Host) -> Result<Connection> {
    crate::host_db::open(&host.home.join("host"))
}
fn native(ctx: &DomainExecutionContext<'_>) -> bool {
    ctx.surface == DomainSurface::NativeDesktopLoopback
}
pub(crate) fn topic(project: &str) -> String {
    format!("worktree:{project}")
}
fn list(host: &Host, logical: &str, local: bool) -> Result<WorktreeList> {
    let db = open(host)?;
    let mut stmt=db.prepare("SELECT w.worktree_id,w.branch_name,w.base_ref,w.base_commit,w.execution_project_id,
        json_extract(r.result_json,'$.threadId'),w.setup_state,CASE WHEN ? THEN w.setup_output_tail END,
        w.held_first_send_json IS NOT NULL,w.lifecycle_state,w.landed_state,w.landed_source_head,
        json_extract(r.result_json,'$.continuedFrom')
        FROM worktrees w JOIN worktree_requests r USING(worktree_id,logical_project_id)
        WHERE w.logical_project_id=? ORDER BY w.created_at_ms DESC")?;
    // Include the initial provisioning event before checkout has a tree ID.
    // Auxiliary land/retry/release receipts do not publish a tree transition.
    let revision = db.query_row(
        "SELECT coalesce(sum(revision),0) FROM worktree_requests
         WHERE logical_project_id=? AND (worktree_id IS NOT NULL OR json_extract(result_json,'$.kind')='checkout')",
        [logical],
        |r| r.get(0),
    )?;
    let mut worktrees = Vec::new();
    let mut rows = stmt.query(params![local, logical])?;
    while let Some(r) = rows.next()? {
        worktrees.push(WorktreeItem {
            worktree_id: r.get(0)?,
            branch_name: r.get(1)?,
            base_ref: r.get(2)?,
            base_commit: r.get(3)?,
            execution_project_id: r.get(4)?,
            thread_id: r.get(5)?,
            setup_state: r.get(6)?,
            setup_output_tail: r.get(7)?,
            queued: r.get(8)?,
            lifecycle_state: r.get(9)?,
            landed_state: r.get(10)?,
            landed_source_head: r.get(11)?,
            continued_from: r.get(12)?,
        });
    }
    Ok(WorktreeList {
        worktrees,
        revision,
    })
}
pub(super) fn publish(host: &Host, project: &str) {
    // One topic across transports. Private output is only hydrated by a local list.
    if let Ok(snapshot) = list(host, project, false) {
        host.gateway
            .domains
            .watches
            .publish(&topic(project), snapshot.revision, &json!(snapshot));
    }
}
pub(crate) fn baseline(ctx: &DomainExecutionContext<'_>) -> Result<(u32, Value), Error> {
    let s = list(
        ctx.host,
        ctx.canonical_project_id.ok_or_else(invalid)?,
        native(ctx),
    )
    .map_err(Error::Indeterminate)?;
    Ok((s.revision, json!(s)))
}
fn tree(host: &Host, project: &str, id: &str) -> Result<Value> {
    let row:String=open(host)?.query_row("SELECT r.result_json FROM worktree_requests r JOIN worktrees w USING(worktree_id,logical_project_id)
        WHERE w.logical_project_id=? AND w.worktree_id=? AND w.lifecycle_state='active'",params![project,id],|r|r.get(0))?;
    let v: Value = serde_json::from_str(&row)?;
    ensure!(v["projectId"] == project, "project changed");
    Ok(v)
}
fn snapshots(host: &Host, project: &str, id: &str, local: bool) -> Result<WorktreeSnapshots> {
    let db = open(host)?;
    let mut stmt=db.prepare("SELECT snapshot_id,base_commit,head_commit,branch_name,CASE WHEN ? THEN patch_bytes END FROM worktree_snapshots WHERE logical_project_id=? AND worktree_id=? ORDER BY created_at_ms DESC")?;
    let snapshots = stmt
        .query_map(params![local, project, id], |r| {
            Ok(WorktreeSnapshot {
                snapshot_id: r.get(0)?,
                base_commit: r.get(1)?,
                head_commit: r.get(2)?,
                branch_name: r.get(3)?,
                patch_bytes: r.get::<_, Option<Vec<u8>>>(4)?.map(|b| STANDARD.encode(b)),
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(WorktreeSnapshots { snapshots })
}

pub(crate) async fn query(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    raw: &Value,
) -> Result<Value, Error> {
    let project = ctx.canonical_project_id.ok_or_else(invalid)?;
    let host = ctx.host;
    match name {
        "list" => {
            parse::<WorktreeEmpty>(raw)?;
            Ok(baseline(ctx)?.1)
        }
        "snapshots" => {
            let p: WorktreeKey = parse(raw)?;
            Ok(json!(
                snapshots(host, project, &p.worktree_id, native(ctx))
                    .map_err(Error::Indeterminate)?
            ))
        }
        "options" => {
            parse::<WorktreeEmpty>(raw)?;
            options(host, project)
                .await
                .map(|v| json!(v))
                .map_err(Error::Indeterminate)
        }
        "diff" => {
            let p: WorktreeDiffParams = parse(raw)?;
            let v = tree(host, project, &p.worktree_id).map_err(|_| invalid())?;
            let source = super::project(host, "host", project).map_err(|_| invalid())?;
            let _claims = claims(host, &v).map_err(|_| invalid())?;
            Engine::worktree_diff(
                &source.workspace,
                &v,
                p.target_branch.as_deref(),
                native(ctx),
            )
            .await
            .map_err(Error::Indeterminate)
        }
        _ => Err(invalid()),
    }
}

async fn options(host: &Host, id: &str) -> Result<WorktreeOptions> {
    let registration = project(host, "host", id)?;
    let (default_branch, branches) = Engine::worktree_branches(&registration.workspace).await?;
    let store = library_store::read_source(host, "host")?;
    let environments = store["projects"][id]["worktreeEnvironments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            Some(WorktreeEnvironment {
                id: e["id"].as_str()?.into(),
                name: e["name"].as_str()?.into(),
                has_setup: !platform_script(&e["setup"]).ok()?.is_empty(),
            })
        })
        .collect();
    Ok(WorktreeOptions {
        default_branch,
        branches,
        environments,
    })
}
fn claims(host: &Host, v: &Value) -> Result<crate::server::workspace_ops::WorktreeClaims> {
    let r = &v["record"];
    host.gateway.workbench.workspace_ops.claim_worktrees(&[
        Path::new(required(r, "target")?),
        Path::new(required(r, "directory")?),
    ])
}

pub(super) struct Call<'a> {
    pub(super) scope: String,
    project: &'a str,
    id: &'a str,
    pub(super) authorize: &'a dyn Fn() -> Result<()>,
    params: &'a Value,
}
// Copy digests belong to the Engine receipt, never the desktop projection.
fn snapshot_input(v: &Value, info: &Value) -> Value {
    let mut input = v.clone();
    input["copiedFiles"] = info["copiedFiles"].clone();
    input
}

impl Call<'_> {
    pub(super) fn original(&self, host: &Host, creation: &str) -> Result<Value> {
        let v = tree(host, self.project, required(self.params, "worktreeId")?)?;
        ensure!(v["requestId"] == creation, "worktree changed");
        Ok(v)
    }

    pub(super) async fn checkpoint(
        &self,
        host: &Host,
        v: &mut Value,
        info: &Value,
        source: &Path,
    ) -> Result<(String, Vec<u8>)> {
        let id = required(self.params, "worktreeId")?;
        let permanent = self.params["confirmPermanentLoss"] == true;
        let (head, bytes, blocked) =
            Engine::worktree_snapshot(source, &snapshot_input(v, info)).await?;
        ensure!(info["deleteHead"] == head, "worktree head changed");
        (self.authorize)()?;
        if !blocked.is_empty() && !permanent {
            v["deletion"]["unsnapshottable"] = json!(blocked);
            anyhow::bail!("permanent loss confirmation required")
        }
        // The snapshot table only accepts complete, lossless checkpoints.
        if blocked.is_empty() && !bytes.is_empty() {
            ensure!(open(host)?.execute("INSERT INTO worktree_snapshots(snapshot_id,worktree_id,logical_project_id,thread_id,base_commit,head_commit,branch_name,lossless,patch_bytes,created_at_ms)
                SELECT ?,worktree_id,logical_project_id,?,base_commit,?,branch_name,1,?,? FROM worktrees
                WHERE logical_project_id=? AND worktree_id=? AND lifecycle_state='deleting'",
                params![uuid::Uuid::new_v4().to_string(),v["threadId"].as_str(),head,bytes,chrono::Utc::now().timestamp_millis(),self.project,id])?==1,"snapshot not saved");
        }
        Ok((head, bytes))
    }

    pub(super) async fn discard(
        &self,
        host: &Host,
        v: &mut Value,
        info: &mut Value,
        source: &Path,
        saved: (String, Vec<u8>),
        dispatched: &mut bool,
    ) -> Result<()> {
        let (head, bytes) = saved;
        let home = library_store::source_home(host, "host")?;
        let permanent = self.params["confirmPermanentLoss"] == true;
        info["removing"] = json!(self.id);
        v["engineReceipt"] = info.clone();
        persist_and_notify(host, &home, v)?;
        *dispatched = true;
        let creation = required(v, "requestId")?.to_owned();
        Engine::discard_worktree(
            source,
            &snapshot_input(v, info),
            &head,
            &bytes,
            permanent,
            || {
                (self.authorize)()?;
                ensure!(!host.swarm_protects(&creation)?, "worktree protected");
                lifecycle::stopped(host, v)
            },
        )
        .await?;
        *dispatched = false;
        v["heldFirstSend"] = Value::Null;
        v["deleted"] = json!(true);
        v["deletedAt"] = json!(timestamp());
        v["deletion"]["status"] = json!("succeeded");
        v["deletion"]["result"] = json!({"creationId":creation,"requestId":self.id,"removed":true});
        Ok(())
    }

    async fn allocate(&self, host: &Rc<Host>, home: &Path) -> Result<WorktreeResult> {
        let p: WorktreeAllocate = serde_json::from_value(self.params.clone())?;
        let opts = options(host, self.project).await?;
        ensure!(
            opts.branches.contains(&p.base_branch),
            "base branch unavailable"
        );
        if let Some(parent) = &p.continued_from {
            ensure!(list(host,self.project,false)?.worktrees.iter().any(|w|w.thread_id.as_ref()==Some(parent)&&w.lifecycle_state=="removed"),"archived thread unavailable");
        }
        let mut params = json!({"operation":"worktreeCreate","projectId":self.project,"requestId":self.id,
            "source":"branch","ref":p.base_branch,"fetchBeforeCreate":false,"continuedFrom":p.continued_from});
        if let Some(environment) = p.environment_id {
            params["environmentId"] = json!(environment)
        }
        let mut v = Box::pin(run_command(host, "host", params, Some(self))).await?;
        ensure!(v["state"] == "created", "checkout failed");
        (self.authorize)()?;
        let target = register_target(host, "host", self.project, home, &mut v, self.id).await?;
        let execution = required(&target, "projectId")?;
        let script = platform_script(&v["environment"]["setup"])?;
        let input = json!([{"type":"text","text":p.first_message}]);
        let mut start = json!({"requestId":self.id,"cwd":target["root"],"dynamicTools":[]});
        if let Some(model) = p.model {
            start["model"] = json!(model);
        }
        let mut parameters = json!({});
        if let Some(effort) = p.reasoning_effort {
            parameters["reasoningEffort"] = json!(effort);
        }
        if let Some(tier) = p.service_tier {
            parameters["serviceTier"] = json!(tier);
        }
        start["parameters"] = parameters;
        if let Some(preset) = p.permission_preset {
            start["options"] = json!({"permissionPreset":preset,"readOnly":p.read_only.unwrap_or(false),"appendInstructions":p.append_instructions.unwrap_or_default(),"approvalTools":[],"preapprovedTools":[]});
        }
        if script.is_empty() {
            start["requestId"] = json!(p.send_id);
            start["firstInput"] = input.clone();
        }
        (self.authorize)()?;
        let reply = request(host, execution, "areal/thread/start", start).await?;
        let thread = reply["thread"]["id"]
            .as_str()
            .or_else(|| reply["threadId"].as_str())
            .context("missing thread")?;
        v["threadId"] = json!(thread);
        session_commands::record_thread_owner(home, execution, thread);
        if script.is_empty() {
            v["turnId"] = reply["turn"]["id"].clone();
            event(&mut v, "ready");
            persist_and_notify(host, home, &mut v)?;
        } else {
            v["heldFirstSend"] = json!({"requestId":p.send_id,"threadId":thread,"input":input,
                "expectedConfigRevision":reply["thread"]["desktop"]["configuration"]["revision"].as_u64().or_else(||reply["configRevision"].as_u64()).context("missing configuration revision")?});
            (self.authorize)()?;
            start_setup(&self.scope, self.id, host, home, &mut v, script)?;
        }
        let id:String=open(host)?.query_row("SELECT worktree_id FROM worktree_requests WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![self.scope,self.project,self.id],|r|r.get(0))?;
        Ok(result(
            &id,
            &v,
            if setup_unsettled(&v) {
                "queued"
            } else {
                "ready"
            },
        ))
    }

    async fn land(
        &self,
        host: &Rc<Host>,
        v: &Value,
        dispatched: &std::cell::Cell<bool>,
    ) -> Result<WorktreeResult> {
        let p: WorktreeLand = serde_json::from_value(self.params.clone())?;
        let creation = required(v, "requestId")?;
        let check = || {
            (self.authorize)()?;
            ensure!(!host.swarm_protects_land(creation)?, "worktree protected");
            Ok(())
        };
        check()?;
        ensure!(v["state"] == "ready", "worktree not ready");
        let source = project(host, "host", self.project)?;
        let target = project(host, "host", required(v, "executionProjectId")?)?;
        let mut registrations = [source.clone(), target];
        registrations.sort_by(|a, b| a.workspace.cmp(&b.workspace));
        let _claims = claims(host, v)?;
        let mut ports = Vec::new();
        let mut gates = Vec::new();
        for reg in &registrations {
            session_commands::ensure_project(host, &reg.project_id).await?;
            gates.push(
                host.gate(&reg.project_id)?
                    .try_read_owned()
                    .context("project busy")?,
            );
            let service = host
                .slots
                .borrow()
                .get(&reg.project_id)
                .and_then(|s| s.service.clone())
                .context("project unavailable")?;
            ports.push(areal_local_service::engine(&service)?);
        }
        let mut admission = Vec::new();
        for port in &ports {
            admission.push(port.worktree_idle_guard().await.context("worktree busy")?);
        }
        let (status, landed) = Engine::land_worktree(
            &source.workspace,
            v,
            &p.expected_oid,
            &p.target_branch,
            p.strategy == "push_branch",
            || {
                check()?;
                dispatched.set(true);
                Ok(())
            },
        )
        .await?;
        let mut out = result(&p.worktree_id, v, status);
        if matches!(status, "merged_local" | "pushed_branch") {
            let mut db = open(host)?;
            let tx = db.transaction()?;
            ensure!(tx.execute("UPDATE worktrees SET landed_state=?,landed_source_head=?,landed_target_ref=?,landed_commit=?,updated_at_ms=? WHERE logical_project_id=? AND worktree_id=? AND lifecycle_state='active'",params![status,p.expected_oid,format!("refs/heads/{}",p.target_branch),landed,chrono::Utc::now().timestamp_millis(),self.project,p.worktree_id])?==1,"landing receipt lost");
            tx.execute("UPDATE worktree_requests SET revision=revision+1, result_json=json_set(result_json,'$.recordRevision',revision+1) WHERE logical_project_id=? AND worktree_id=?",params![self.project,p.worktree_id])?;
            tx.commit()?;
            publish(host, self.project);
            out.landed_source_head = Some(p.expected_oid);
        }
        Ok(out)
    }
}

fn result(id: &str, v: &Value, status: &str) -> WorktreeResult {
    WorktreeResult {
        worktree_id: id.into(),
        execution_project_id: v["executionProjectId"].as_str().map(str::to_owned),
        thread_id: v["threadId"].as_str().map(str::to_owned),
        status: status.into(),
        unsnapshottable: vec![],
        landed_source_head: None,
    }
}
pub(super) fn start_setup(
    scope: &str,
    id: &str,
    host: &Rc<Host>,
    home: &Path,
    v: &mut Value,
    script: String,
) -> Result<()> {
    ensure!(
        !script.is_empty() && !setup_unsettled(v),
        "setup unavailable"
    );
    let path = PathBuf::from(required(&v["record"], "directory")?);
    let process = uuid::Uuid::new_v4().to_string();
    let setup = stable_id(&format!("{scope}:{id}:setup"));

    v["setup"] = json!({"generation":host.identity.generation,"requestId":setup,"processId":process,"status":"running","kind":"setup","startedAt":timestamp()});
    v["setupOutputTail"] = Value::Null;
    event(v, "settingUp");
    persist_and_notify(host, home, v)?;
    let (host, home, mut v) = (host.clone(), home.to_owned(), v.clone());
    tokio::task::spawn_local(async move {
        let outcome = run_script(&host, &path, &script, |pid| {
            v["setup"]["processId"] = json!(pid);
            persist_and_notify(&host, &home, &mut v)
        })
        .await;
        let (code, output) = match outcome {
            Ok((code, raw)) => (code, redacted_tail(&raw)),
            Err(error) => {
                let reason = error
                    .downcast_ref::<areal_runtime_protocol::Error>()
                    .map(|e| format!("{:?}", e.code))
                    .unwrap_or_else(|| "Unavailable".into());
                (None, format!("Setup unavailable ({reason})"))
            }
        };
        if settle_setup(&host, &home, &mut v, code, output).is_err() {
            return;
        }
        if v.get("domainScope").is_none() {
            if code == Some(0) && host.release_swarm_brief(&v).await.is_err() {
                crate::fault_events::record(
                    "swarmBriefUnconfirmed",
                    "host.worktree",
                    "setup",
                    "receipt",
                    true,
                );
            }
        } else if code == Some(0) {
            release_or_fail(&host, &home, &mut v).await;
        }
    });
    Ok(())
}

fn redacted_tail(raw: &[u8]) -> String {
    static SECRET: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)authorization|bearer |api[_-]?key|secret|password|token|ghp_|github_pat_|sk-|private key|://[^/]*@").unwrap()
    });
    let mut tail = String::from_utf8_lossy(raw)
        .lines()
        .map(|line| {
            if SECRET.is_match(line) {
                "[redacted]"
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    if tail.len() > 16384 {
        let mut i = tail.len() - 16384;
        while !tail.is_char_boundary(i) {
            i += 1
        }
        tail.drain(..i);
    }
    tail
}
fn settle_setup(
    host: &Rc<Host>,
    home: &Path,
    v: &mut Value,
    code: Option<i32>,
    output: String,
) -> Result<()> {
    let ok = code == Some(0);
    v["setup"]["status"] = json!(if ok { "succeeded" } else { "failed" });
    v["setup"]["exitCode"] = json!(code);
    v["setup"]["finishedAt"] = json!(timestamp());
    v["setupOutputTail"] = json!(output);
    event(v, if ok { "ready" } else { "failed" });
    persist_and_notify(host, home, v)?;
    if !ok && v.get("domainScope").is_none() {
        host.fail_swarm_setup(v)?;
    }
    Ok(())
}
pub(super) fn recover_setup(host: &Rc<Host>) -> Result<()> {
    let db = open(host)?;
    let mut query = db.prepare(
        "SELECT r.result_json FROM worktrees w JOIN worktree_requests r USING(worktree_id)
         WHERE w.lifecycle_state='active' AND (w.source_scope_key LIKE 'domain:%' OR
           (w.source_scope_key=?2 AND EXISTS(SELECT 1 FROM swarm_members m
              WHERE m.worktree_request_id=w.external_request_id AND m.execution_project_id=w.execution_project_id)))
         AND ((w.setup_state='running' AND json_extract(r.result_json,'$.setup.generation') IS NOT ?1)
              OR (w.setup_state='succeeded' AND w.held_first_send_json IS NOT NULL))",
    )?;
    let rows = query
        .query_map(
            params![
                host.identity.generation,
                db::scope(&host.home.join("workbench/native"))?
            ],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let home = host.home.join("workbench/native");
    for row in rows {
        let Ok(mut v) = serde_json::from_str::<Value>(&row) else {
            continue;
        };
        if v["setup"]["status"] == "running" {
            settle_setup(
                host,
                &home,
                &mut v,
                None,
                "Host restarted before setup completed".into(),
            )?;
        } else if v["setup"]["status"] == "succeeded" {
            // Connections start after lifecycle recovery. Never block Host startup
            // waiting for Core or rerun the successful setup script.
            let host = host.clone();
            let home = home.clone();
            tokio::task::spawn_local(async move {
                release_or_fail(&host, &home, &mut v).await;
            });
        }
    }
    Ok(())
}

async fn release_or_fail(host: &Rc<Host>, home: &Path, v: &mut Value) {
    if release_first_send(host, home, v).await.is_err() {
        // Retain the original input even if the final receipt write failed.
        // The revision check prevents overwriting another setup or deletion.
        v.as_object_mut().unwrap().remove("heldFirstSend");
        v["setup"]["status"] = json!("failed");
        v["setupOutputTail"] =
            json!("First message could not be confirmed. Retry to check the original send.");
        event(v, "failed");
        if persist_and_notify(host, home, v).is_err() {
            crate::fault_events::record(
                "worktreeFirstSendRecoveryFailed",
                "host.worktree",
                "setup",
                "receipt",
                true,
            );
        }
    }
}

async fn release_first_send(host: &Rc<Host>, home: &Path, v: &mut Value) -> Result<()> {
    let raw:String=open(host)?.query_row("SELECT held_first_send_json FROM worktrees WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=? AND setup_state='succeeded' AND setup_exit_code=0 AND setup_request_id=? AND setup_process_id=? AND lifecycle_state='active'",
        params![required(v,"domainScope")?,required(v,"projectId")?,required(v,"requestId")?,required(&v["setup"],"requestId")?,required(&v["setup"],"processId")?],|r|r.get(0))?;
    let held: Value = serde_json::from_str(&raw)?;
    ensure!(v["threadId"] == held["threadId"], "thread changed");
    let execution = required(v, "executionProjectId")?.to_owned();
    // Mark the original send ID before dispatch. A lost reply must never
    // turn into a second send on retrySetup or on Host startup.
    ensure!(
        v["firstSendRequestId"].is_null() || v["firstSendRequestId"] == held["requestId"],
        "first send changed"
    );
    v["firstSendRequestId"] = held["requestId"].clone();
    persist_and_notify(host, home, v)?;
    let turn = request(host, &execution, "areal/turn/start", held).await?;
    v["turnId"] = turn["turn"]["id"].clone();
    v["heldFirstSend"] = Value::Null;
    persist_and_notify(host, home, v)
}
pub(super) async fn cleanup(
    host: &Host,
    home: &Path,
    v: &mut Value,
    script: &str,
    id: &str,
) -> Result<()> {
    let path = PathBuf::from(required(&v["record"], "directory")?);
    let process = uuid::Uuid::new_v4().to_string();
    v["cleanup"] = json!({"requestId":stable_id(&format!("{id}:cleanup")),"processId":process,"status":"running"});
    persist_and_notify(host, home, v)?;
    let (code, _) = run_script(host, &path, script, |pid| {
        v["cleanup"]["processId"] = json!(pid);
        persist_and_notify(host, home, v)
    })
    .await?;
    v["cleanup"]["status"] = json!(if code == Some(0) {
        "succeeded"
    } else {
        "failed"
    });
    persist_and_notify(host, home, v)?;
    ensure!(code == Some(0), "worktree cleanup failed");
    Ok(())
}

pub(crate) async fn mutate(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    params: &Value,
) -> Result<Value, Error> {
    let host = ctx.host;
    let project = ctx.canonical_project_id.ok_or_else(invalid)?;
    let (id, authorize) = ctx.mutation.ok_or_else(invalid)?;
    if !native(ctx) {
        return Err(invalid());
    }
    let call = Call {
        scope: format!("domain:{}:{project}", ctx.principal_id),
        project,
        id,
        authorize,
        params,
    };
    // A known refusal before Git dispatch must not strand the caller in
    // receipt recovery. From the write boundary onwards, preserve uncertainty.
    let dispatched = std::cell::Cell::new(false);
    let recorded = std::cell::Cell::new(false);
    let execute = async {
        let home = library_store::source_home(host, "host")?;
        authorize()?;
        if name == "allocate" {
            dispatched.set(true);
            return call.allocate(host, &home).await;
        }
        let key = required(params, "worktreeId")?;
        let mut v = tree(host, project, key)?;
        let creation = required(&v, "requestId")?.to_owned();
        match name {
            "retrySetup" => ensure!(
                v["setup"]["status"] == "failed"
                    && (v["domainScope"] == call.scope
                        || (v.get("domainScope").is_none() && host.swarm_can_retry_setup(key)?)),
                "setup not retryable"
            ),
            "land" => ensure!(!host.swarm_protects_land(&creation)?, "worktree protected"),
            "release" => ensure!(!host.swarm_protects(&creation)?, "worktree protected"),
            _ => anyhow::bail!("unknown worktree command"),
        }
        let now = chrono::Utc::now().timestamp_millis();
        open(host)?.execute("INSERT INTO worktree_requests(source_scope_key,logical_project_id,external_request_id,params_digest,status,result_json,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'pending',?,?,?)",
            params![call.scope,project,id,storage::digest(&serde_json::to_vec(params)?),json!({"operation":name,"worktreeId":key}).to_string(),now,now])?;
        recorded.set(true);
        let out = match name {
            "retrySetup" => {
                if v["setup"]["exitCode"] == 0 {
                    authorize()?;
                    dispatched.set(true);
                    settle_setup(host, &home, &mut v, Some(0), String::new())?;
                    release_or_fail(host, &home, &mut v).await;
                    let status = if v["setup"]["status"] == "failed" {
                        "blocked"
                    } else {
                        "ready"
                    };
                    result(key, &v, status)
                } else {
                    let script = platform_script(&v["environment"]["setup"])?;
                    dispatched.set(true);
                    authorize()?;
                    start_setup(&call.scope, call.id, host, &home, &mut v, script)?;
                    result(key, &v, "queued")
                }
            }
            "land" => call.land(host, &v, &dispatched).await?,
            "release" => {
                dispatched.set(true);
                let removed=Box::pin(run_command(host,"host",json!({"operation":"worktreeDelete","worktreeRequestId":creation,"requestId":id,"projectId":project}),Some(&call))).await?;
                ensure!(
                    removed["deletion"]["status"] != "unknown",
                    "removal unconfirmed"
                );
                let mut out = result(key, &v, "blocked");
                if removed["deleted"] == true {
                    out.status = "removed".into();
                    open(host)?.execute("UPDATE worktrees SET landed_state='discarded',held_first_send_json=NULL WHERE logical_project_id=? AND worktree_id=? AND lifecycle_state='removed'",params![project,key])?;
                    publish(host, project);
                } else if let Some(paths) = removed["deletion"]["unsnapshottable"].as_array() {
                    out.status = "confirmation_required".into();
                    out.unsnapshottable = serde_json::from_value(json!(paths))?;
                }
                out
            }
            _ => anyhow::bail!("unknown worktree command"),
        };
        open(host)?.execute("UPDATE worktree_requests SET status='created',result_json=?,updated_at_ms=? WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![json!(out).to_string(),chrono::Utc::now().timestamp_millis(),call.scope,project,id])?;
        Ok::<_, anyhow::Error>(out)
    };
    execute.await.map(|out| json!(out)).map_err(|err| {
        if recorded.get() && let Ok(db) = open(host) {
            let _ = db.execute(
                "UPDATE worktree_requests SET status=?,updated_at_ms=? WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=? AND status='pending'",
                params![if dispatched.get() { "unknown" } else { "failed" }, chrono::Utc::now().timestamp_millis(),call.scope,project,id],
            );
        }
        if dispatched.get() {
            Error::Indeterminate(err)
        } else {
            Error::Rejected {
                code: "RESOURCE_UNAVAILABLE",
                message: "worktree unavailable".into(),
            }
        }
    })
}

/// Other clients can address the empty thread as soon as it is registered.
/// Only release_first_send may dispatch while the original input is held.
pub(crate) fn allow_send(host: &Host, execution: &str, thread: &str) -> Result<()> {
    let held: bool = open(host)?.query_row(
        "SELECT EXISTS(SELECT 1 FROM worktrees w JOIN worktree_requests r USING(worktree_id, logical_project_id)
         WHERE w.execution_project_id=? AND json_extract(r.result_json,'$.threadId')=?
         AND (w.held_first_send_json IS NOT NULL OR w.lifecycle_state IN ('removed','deleting')
           OR EXISTS(SELECT 1 FROM swarm_members m WHERE m.execution_project_id=w.execution_project_id
             AND m.worktree_request_id=w.external_request_id AND (m.state='starting' OR m.blocked_reason='SETUP_FAILED'))))",
        params![execution, thread],
        |r| r.get(0),
    )?;
    ensure!(!held, "RESOURCE_UNAVAILABLE");
    Ok(())
}

pub(crate) fn setup_demand(host: &Host, project: Option<&str>) -> Result<bool> {
    open(host)?.query_row("SELECT EXISTS(SELECT 1 FROM worktrees w JOIN worktree_requests r USING(worktree_id,logical_project_id)
        WHERE w.setup_state='running' AND w.setup_request_id IS NOT NULL AND w.setup_process_id IS NOT NULL
        AND json_extract(r.result_json,'$.setup.generation')=?
        AND (? IS NULL OR w.execution_project_id=? OR w.logical_project_id=?))",
        params![host.identity.generation,project,project,project],|r|r.get(0)).map_err(Into::into)
}

/// A fresh attached Runtime uses its restricted deployment root, independent
/// of the project's profile. Scripts travel over private stdin, never argv.
async fn run_script(
    host: &Host,
    path: &Path,
    script: &str,
    started: impl FnOnce(&str) -> Result<()>,
) -> Result<(Option<i32>, Vec<u8>)> {
    use areal_runtime_protocol::{
        CloseStdin, Limits, ProcessInput, ProcessState, ReadOutput, StartProcess,
    };
    ensure!(
        path.is_absolute() && path.canonicalize()? == path && path.is_dir(),
        "worktree identity changed"
    );
    let bin = areal_local_service::runtime_bin_dir(&host.bin);
    let runtime = areal_runtime_client::Client::launch_with_command_path(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        path,
        true,
        &Limits {
            wall_time_ms: 600_000,
            ..Limits::default()
        },
        "/usr/bin:/bin:/usr/sbin:/sbin",
    )
    .await?;
    let result = async {
        let process = runtime
            .start(StartProcess {
                scope_id: runtime.info().root_scope_id.clone(),
                operation_id: runtime.operation_id(),
                required_read_path: None,
                argv: vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    r#"export AREAL_WORKTREE_PATH="$PWD"; script=$(cat) || exit 1; eval "$script""#
                        .into(),
                ],
                cwd: "workspace://repo".into(),
                env: BTreeMap::new(),
                tty: false,
                pipe_stdin: true,
                detach: false,
                limits: Default::default(),
            })
            .await?
            .process_id;
        started(&process)?;
        for chunk in script.as_bytes().chunks(16384) {
            runtime
                .write(ProcessInput {
                    operation_id: runtime.operation_id(),
                    process_id: process.clone(),
                    data_base64: STANDARD.encode(chunk),
                })
                .await?;
        }
        runtime
            .close_stdin(CloseStdin {
                operation_id: runtime.operation_id(),
                process_id: process.clone(),
            })
            .await?;
        let exit = runtime.wait(&process).await?;
        ensure!(
            exit.process_id == process && exit.cleanup_confirmed,
            "process exit unconfirmed"
        );
        let mut after = None;
        let mut tail = Vec::new();
        loop {
            let page = runtime
                .output(ReadOutput {
                    process_id: process.clone(),
                    after,
                    max_bytes: 65536,
                    wait_ms: 0,
                })
                .await?;
            for chunk in page.chunks {
                tail.extend(STANDARD.decode(chunk.data_base64)?);
                tail.drain(..tail.len().saturating_sub(16384));
            }
            if page.closed {
                break;
            }
            after = Some(page.next_cursor);
        }
        let code = if exit.state == ProcessState::Exited
            && exit.signal.is_none()
            && !exit.sandbox_denied
            && exit.stop_reason.is_none()
            && exit.cleanup_error.is_none()
        {
            exit.exit_code
        } else {
            None
        };
        Ok((code, tail))
    }
    .await;
    runtime.shutdown().await?;
    result
}
