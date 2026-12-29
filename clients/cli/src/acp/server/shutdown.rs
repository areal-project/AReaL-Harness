use super::*;
use anyhow::{Context, ensure};
use futures_util::{StreamExt, stream};
use tokio::time::{Instant, timeout_at};

struct Pending {
    session_id: String,
    request_id: String,
    turn_id: Option<String>,
    cwd: PathBuf,
    data_dir: PathBuf,
    rpc: Option<RpcClient>,
    start: Option<JoinHandle<StartOutcome>>,
}
impl Pending {
    async fn finish(&mut self, backend: &Arc<Backend>) -> Result<()> {
        if let Some(start) = self.start.as_mut() {
            match tokio::time::timeout(Duration::from_millis(650), &mut *start).await {
                Ok(Ok(StartOutcome::Rejected)) => return Ok(()),
                Ok(Ok(StartOutcome::Admitted(id))) => self.turn_id = Some(id),
                _ => start.abort(),
            }
        }
        let sid = &self.session_id;
        let connection;
        let rpc = if let Some(rpc) = self.rpc.as_ref() {
            rpc
        } else {
            connection = backend
                .reattach_workspace(sid, &self.cwd, &self.data_dir)
                .await?;
            &connection.rpc
        };
        let ReconcileOutcome::Admitted(id, rpc, _binding) = reconcile_turn_admission(
            rpc,
            backend,
            &self.cwd,
            &self.data_dir,
            sid,
            &self.request_id,
        )
        .await
        else {
            bail!("missing turn admission receipt")
        };
        ensure!(
            self.turn_id.as_ref().is_none_or(|known| *known == id),
            "turn admission mismatch"
        );
        self.turn_id = Some(id.clone());
        finish_turn(&rpc, sid, &id).await.map(|_| ())
    }
}

// 对账失败或任务被取消时保留原记录，只有原请求对应的轮次已终结才可移除。
pub(super) async fn cancel_disconnected(
    backend: Arc<Backend>,
    item: UnresolvedTurn,
) -> Option<UnresolvedTurn> {
    let connection = backend
        .reattach_workspace(&item.session_id, &item.cwd, &item.data_dir)
        .await
        .ok()?;
    let query = json!({"threadId":item.session_id,"requestId":item.request_id});
    let rpc = &connection.rpc;
    let settled = if let Ok(value) = rpc.call("areal/request/read", query).await
        && extract_admitted_turn_id(&value, &item.session_id, &item.request_id).as_ref()
            == Some(&item.turn_id)
    {
        matches!(
            tokio::time::timeout(
                Duration::from_secs(2),
                finish_turn(rpc, &item.session_id, &item.turn_id)
            )
            .await,
            Ok(Ok(_))
        )
    } else {
        false
    };
    backend
        .release_workspace_binding(&connection.data_dir)
        .await;
    settled.then_some(item)
}

// 先核实原轮次；保护条件由 Core 在同一把锁下再次校验。已有待处理队列时不发会暂停队列的停止请求。
pub(super) async fn finish_turn(rpc: &RpcClient, sid: &str, id: &str) -> Result<bool> {
    let mut interrupted = None;
    loop {
        let params = json!({
            "threadId":sid,
            "mode":"bounded",
            "maxBytes":areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES
        });
        let response = rpc.call("areal/thread/observe", params).await?;
        let thread = &response["thread"];
        ensure!(thread["id"] == sid, "thread identity changed");
        let turn = thread["turns"]
            .as_array()
            .and_then(|turns| turns.iter().find(|t| t["id"] == id))
            .context("owned turn no longer observable")?;
        match turn["status"].as_str() {
            Some("completed" | "failed") => return Ok(false),
            Some("interrupted") => return Ok(true),
            Some("inProgress") => (),
            _ => bail!("unknown turn status"),
        }
        if let Some(Err(error)) = interrupted {
            bail!("interrupt rejected: {error}");
        }
        if interrupted.is_none()
            && !thread["desktop"]["queue"]["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["status"] == "pending"))
        {
            interrupted = Some(interrupt_admitted_turn(rpc, sid, id).await);
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

pub(super) async fn drain(
    backend: &Arc<Backend>,
    sessions: HashMap<String, SessionState>,
    disconnected: Vec<UnresolvedTurn>,
    unknown: Vec<(String, String, PathBuf)>,
    deadline: Instant,
) -> Result<()> {
    let mut records: Vec<_> = unknown
        .into_iter()
        .map(|(sid, request, data_dir)| json!({"sessionId":sid,"requestId":request,"dataDir":data_dir}))
        .collect();
    let mut jobs = Vec::new();
    for (session_id, state) in sessions {
        // 保留事件接收端直到 RPC 完成，否则收到终态通知会导致传输层先断开。
        if let Some(active) = state.active_prompt
            && active.pending_settlement.is_none()
        {
            jobs.push(Pending {
                session_id,
                request_id: active.start_request_id,
                turn_id: active.turn_id,
                cwd: state.cwd,
                data_dir: state.data_dir,
                rpc: Some(state.rpc),
                start: active.start_task,
            });
        }
    }
    jobs.extend(disconnected.into_iter().map(|t| Pending {
        session_id: t.session_id,
        request_id: t.request_id,
        turn_id: Some(t.turn_id),
        cwd: t.cwd,
        data_dir: t.data_dir,
        rpc: None,
        start: None,
    }));
    let mut work = stream::iter(jobs)
        .map(|mut job| async move {
            if Instant::now() < deadline
                && matches!(timeout_at(deadline, job.finish(backend)).await, Ok(Ok(())))
            {
                return None;
            }
            if let Some(start) = &job.start {
                start.abort();
            }
            Some(json!({
                "sessionId":job.session_id,
                "requestId":job.request_id,
                "turnId":job.turn_id,
                "dataDir":job.data_dir
            }))
        })
        .buffer_unordered(8);
    while let Some(record) = work.next().await {
        records.extend(record);
    }
    if !records.is_empty() {
        backend.record_unresolved(&records)?;
        bail!("ACP shutdown with {} unresolved turn(s)", records.len());
    }
    Ok(())
}
