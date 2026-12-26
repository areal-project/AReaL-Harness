//! `areal-nsh-native`：连接 NSH TSX 与纯 Rust 共享内核 `areal-client-core` 的薄绑定层。
//! 不持有任何 Electron/Host 原生前端租约，只通过同用户控制连接发现端点，持有独立设备密钥。

use areal_client_core::{
    HistoryPageResponse, ReceiptOutcome, SessionAccess, SessionClientCore, SessionEvent,
    SessionFreshness, ShellDelta, ShellSubscriptionIdentity, ShellView, SubmissionLedger,
    SubscriptionIdentity,
};
use areal_client_core::{command, find, recovery, sidebar};
use nsh_base::text_view::{Document, MarkdownStream, Parser};
use nsh_core::prelude::*;
use serde_json::{Value, json};
mod auth;
mod browser;
mod uploads;
fn parse<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, String> {
    serde_json::from_str(raw).map_err(|_| "Invalid bridge input".into())
}

// 多选对话框取消时返回空列表，桥接层沿用空值，避免触发上传。
async fn selected_files() -> Result<Option<Vec<std::path::PathBuf>>, String> {
    let paths = FileDialog::new().open_files().await?;
    Ok((!paths.is_empty()).then_some(paths))
}

/// 每个消息独享的增量 Markdown 解析器。
#[class]
pub struct MarkdownDocument {
    stream: MarkdownStream,
    text: String,
}
#[class]
impl MarkdownDocument {
    /// 创建空文档。
    pub fn new() -> Self {
        Self {
            stream: MarkdownStream::new(Parser::new()),
            text: String::new(),
        }
    }
    /// 追加或替换文本，返回当前文档。
    pub fn update(&mut self, source: String) -> Document {
        self.text.clone_from(&source);
        self.stream.update(source)
    }
    /// 仅将新增后缀跨桥传入，MarkdownStream 自行复用已稳定的块。
    pub fn append(&mut self, suffix: String) -> Document {
        self.text.push_str(&suffix);
        self.stream.update(self.text.clone())
    }
}

#[native_module("areal-nsh-native")]
fn native(registry: &mut Registry) {
    registry.class::<SessionBridge>();
    registry.class::<MarkdownDocument>();
}

/// 暴露给 NSH TSX 的纯状态机桥接类，内部委托给 `areal_client_core::SessionClientCore`。
#[class]
pub struct SessionBridge {
    core: SessionClientCore,
    index: find::ThreadIndex,
}

#[class]
impl SessionBridge {
    /// 创建一个空的会话状态机实例。
    pub fn new() -> Self {
        Self {
            core: SessionClientCore::new(),
            index: Default::default(),
        }
    }

    /// 安装 `conversation.open` 权威快照并建立订阅代际基线。
    pub fn install_session(
        &mut self,
        identity_json: String,
        access_json: String,
        snapshot_json: String,
    ) -> Result<(), String> {
        let identity: SubscriptionIdentity =
            serde_json::from_str(&identity_json).map_err(|e| format!("invalid identity: {e}"))?;
        let access: SessionAccess =
            serde_json::from_str(&access_json).map_err(|e| format!("invalid access: {e}"))?;
        let snapshot: serde_json::Value =
            serde_json::from_str(&snapshot_json).map_err(|e| format!("invalid snapshot: {e}"))?;
        self.core.install_session(identity, access, snapshot);
        Ok(())
    }

    /// 合入 Host 推送的 `session.updated` / `session.invalidated` 事件，返回声明式副作用 JSON。
    pub fn apply_event(&mut self, event_json: String) -> Result<String, String> {
        let event: SessionEvent =
            serde_json::from_str(&event_json).map_err(|e| format!("invalid event: {e}"))?;
        let effects = self.core.apply_event(event);
        serde_json::to_string(&effects).map_err(|e| e.to_string())
    }

    /// 校验并前置合入历史分页响应。
    pub fn apply_history_page(&mut self, page_json: String) -> Result<String, String> {
        let page: HistoryPageResponse =
            serde_json::from_str(&page_json).map_err(|e| format!("invalid history page: {e}"))?;
        let effects = self
            .core
            .apply_history_page(page)
            .map_err(|e| e.to_owned())?;
        serde_json::to_string(&effects).map_err(|e| e.to_string())
    }

    /// 登记一次逻辑发送，重复 `request_id` 返回 `false`。
    pub fn begin_submission(
        &mut self,
        request_id: String,
        project_id: String,
        thread_id: String,
        draft_revision: u32,
    ) -> bool {
        self.core
            .begin_submission(request_id, project_id, thread_id, u64::from(draft_revision))
    }

    /// 传输断开：将所有在途提交收敛为 `UNKNOWN`，不发出任何自动重发副作用。
    pub fn on_transport_lost(&mut self, reason: String) -> Result<String, String> {
        let effects = self.core.on_transport_lost(reason);
        serde_json::to_string(&effects).map_err(|e| e.to_string())
    }

    /// 重连后为全部 `UNKNOWN` 提交生成只读回执核查副作用。
    pub fn on_connected(&self) -> Result<String, String> {
        let effects = self.core.on_connected();
        serde_json::to_string(&effects).map_err(|e| e.to_string())
    }

    /// 用 Host 权威回执结算原提交；若用户已继续编辑草稿则不触发误清草稿。
    pub fn settle_submission_receipt(
        &mut self,
        request_id: String,
        outcome_json: String,
        current_draft_revision: u32,
    ) -> Result<String, String> {
        let outcome: ReceiptOutcome =
            serde_json::from_str(&outcome_json).map_err(|e| format!("invalid outcome: {e}"))?;
        let effects = self.core.settle_submission_receipt(
            &request_id,
            outcome,
            u64::from(current_draft_revision),
        );
        serde_json::to_string(&effects).map_err(|e| e.to_string())
    }

    /// 导出可持久化的提交账本 JSON（用于客户端重启恢复）。
    pub fn export_ledger_json(&self) -> Result<String, String> {
        serde_json::to_string(&self.core.submissions).map_err(|e| e.to_string())
    }

    /// 模拟或执行重启恢复：还原账本并将残留 `InFlight` 收敛为 `UNKNOWN`。
    pub fn restore_ledger_json(&mut self, ledger_json: String) -> Result<(), String> {
        let ledger: SubmissionLedger =
            serde_json::from_str(&ledger_json).map_err(|e| format!("invalid ledger: {e}"))?;
        self.core.submissions = SessionClientCore::restore_with_ledger(ledger).submissions;
        Ok(())
    }

    /// 当前有界会话快照 JSON。
    #[getter]
    pub fn snapshot_json(&self) -> String {
        self.core
            .session
            .as_ref()
            .and_then(|s| serde_json::to_string(&s.snapshot).ok())
            .unwrap_or_else(|| "null".to_owned())
    }

    /// 当前会话新鲜度状态（`idle` / `fresh` / `stale`）。
    #[getter]
    pub fn freshness(&self) -> String {
        match self.core.freshness {
            SessionFreshness::Idle => "idle".to_owned(),
            SessionFreshness::Fresh => "fresh".to_owned(),
            SessionFreshness::Stale { .. } => "stale".to_owned(),
        }
    }

    /// 当前处于 `UNKNOWN` 待核查状态的提交数量。
    #[getter]
    pub fn pending_unknown_count(&self) -> u32 {
        self.core.submissions.pending_unknown_ids().len() as u32
    }

    /// 安装 `shell.subscribe` 权威快照（多项目与导航列表）。
    pub fn install_shell_snapshot(
        &mut self,
        identity_json: String,
        view_json: String,
    ) -> Result<(), String> {
        let identity: ShellSubscriptionIdentity = serde_json::from_str(&identity_json)
            .map_err(|e| format!("invalid shell identity: {e}"))?;
        let view: ShellView =
            serde_json::from_str(&view_json).map_err(|e| format!("invalid shell view: {e}"))?;
        self.core
            .shell
            .install_snapshot(identity, view)
            .map_err(|e| e.to_string())
    }

    /// 合入 `shell.updated` 增量，严格校验连接/代际/序号连续性。
    pub fn apply_shell_delta(
        &mut self,
        identity_json: String,
        delta_json: String,
    ) -> Result<bool, String> {
        let identity: ShellSubscriptionIdentity = serde_json::from_str(&identity_json)
            .map_err(|e| format!("invalid shell identity: {e}"))?;
        let delta: ShellDelta =
            serde_json::from_str(&delta_json).map_err(|e| format!("invalid shell delta: {e}"))?;
        self.core
            .shell
            .apply_delta(identity, delta)
            .map_err(|e| e.to_string())
    }

    /// 导出当前壳层项目列表 JSON，供侧栏渲染多项目/线程摘要。
    #[getter]
    pub fn shell_projects_json(&self) -> String {
        self.core
            .shell
            .view
            .as_ref()
            .and_then(|view| serde_json::to_string(&view.projects).ok())
            .unwrap_or_else(|| "[]".to_owned())
    }

    /// 只读启动器指定的私有短期票据，每次重连重新打开文件以支持原子轮换。
    pub fn read_local_host_ticket(&self) -> Result<String, String> {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

        if !cfg!(feature = "isolated-verification") {
            return Err("Ticket files require the isolated runner".into());
        }
        let path = std::env::var_os("AREAL_NSH_TICKET_FILE").ok_or("Host ticket unavailable")?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| "Host ticket unavailable")?;
        let meta = file.metadata().map_err(|_| "Host ticket unavailable")?;
        if !meta.is_file()
            || meta.mode() & 0o777 != 0o600
            || meta.uid() != unsafe { libc::geteuid() }
        {
            return Err("Host ticket file must be private".into());
        }
        let mut raw = String::new();
        file.take(8193)
            .read_to_string(&mut raw)
            .map_err(|_| "Invalid Host ticket")?;
        if raw.len() > 8192 {
            return Err("Invalid Host ticket".into());
        }
        Ok(raw)
    }

    /// 后台核验本代 JPEG，像素由调用方按订阅生命周期持有。
    pub async fn browser_frame(bytes: Vec<u8>, subscription: String, last: f64) -> Option<String> {
        browser::frame(bytes, subscription, last).await
    }

    /// 发现同用户 Host，返回待批准请求或本次连接的单次票据。
    pub async fn connect_host() -> Result<String, String> {
        auth::connect().await
    }

    /// 只返回系统选择器选中的路径，取消时返回空值。
    pub async fn pick_files() -> Result<Option<Vec<String>>, String> {
        let paths = selected_files().await?;
        paths
            .map(|items| {
                items
                    .into_iter()
                    .map(|path| {
                        path.into_os_string()
                            .into_string()
                            .map_err(|_| "Invalid file path".to_owned())
                    })
                    .collect()
            })
            .transpose()
    }

    /// 选择并读取附件，取消时不发起上传。
    pub async fn pick_uploads() -> Result<Option<String>, String> {
        selected_files().await?.map(uploads::prepare).transpose()
    }

    /// 判断命令是否应继续核查。
    pub fn settle_command(&self, raw: String) -> Result<String, String> {
        Ok(json!(command::settle_host_command(&parse(&raw)?)).to_string())
    }
    /// 判断最终准入结果，待定仍为未知。
    pub fn admit_command(&self, raw: String) -> Result<String, String> {
        Ok(json!(command::admit_host_command(&parse(&raw)?)).to_string())
    }
    /// 按原命令身份校验发送回执。
    pub fn send_receipt(
        &self,
        host: String,
        project: String,
        thread: String,
        id: String,
        raw: String,
    ) -> Result<String, String> {
        // 协议将 projectId 从扩展字段提升为显式字段后，也要校验原项目。
        let wire: Value = parse(&raw)?;
        if [&wire, &wire["target"]]
            .iter()
            .any(|item| item.get("projectId").is_some_and(|p| p != &project))
        {
            return Ok(json!(ReceiptOutcome::StillUnknown).to_string());
        }
        let locator=serde_json::from_value(json!({"hostId":host,"commandId":id,"method":"session.send","projectId":project,"threadId":thread,"state":{"kind":"inFlight"}})).map_err(|_|"Invalid locator")?;
        let mut outcome = json!(recovery::receipt_outcome(
            &locator,
            &host,
            &project,
            &parse(&raw)?
        ));
        if outcome["outcome"] == "accepted"
            && let Some(id) = wire["receipt"]["queueItemId"]
                .as_str()
                .or_else(|| wire["queueItemId"].as_str())
                .filter(|id| !id.is_empty())
        {
            if outcome["turnId"].is_string() {
                return Ok(json!(ReceiptOutcome::StillUnknown).to_string());
            }
            outcome["queueItemId"] = json!(id);
        }
        Ok(outcome.to_string())
    }
    /// 选择原所有者和授权内的回执来源。
    pub fn select_receipt(&self, raw: String) -> Result<String, String> {
        use command::*;
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Request {
            host_id: String,
            request_id: String,
            gateway_owner: Option<String>,
            fallback_owner: String,
            state: String,
            threads: Vec<String>,
            #[serde(default)]
            tasks: bool,
            #[serde(default)]
            desktop: bool,
            #[serde(default)]
            draft: Value,
            #[serde(default)]
            native: Value,
        }
        let r: Request = parse(&raw)?;
        let id = &r.request_id;
        let gateway = r.gateway_owner.as_deref();
        let source = if should_read_draft(&r.state, &r.threads, r.tasks)
            && draft_receipt_matches(&r.draft, id, &r.threads)
        {
            "draft"
        } else if should_read_native(&r.state, gateway, r.desktop)
            && native_receipt_matches(&r.native, id).is_some()
        {
            "native"
        } else {
            "none"
        };
        Ok(json!({"source":source,"owner":choose_receipt_owner(gateway,&r.fallback_owner),"key":pending_owner_key(&r.host_id,id)}).to_string())
    }
    /// 判断该行是否豁免分页。
    pub fn sidebar_exempt(&self, row: String) -> Result<bool, String> {
        Ok(sidebar::is_exempt_pagination_row(&parse(&row)?))
    }
    /// 计算可见索引及隐藏数量。
    pub fn sidebar_page(&self, rows: String, limit: Option<u32>) -> Result<String, String> {
        let rows: Vec<_> = parse(&rows)?;
        let indices = sidebar::select_displayed_rows(&rows, limit.map(|n| n as usize));
        Ok(json!({"hiddenCount":rows.len()-indices.len(),"indices":indices}).to_string())
    }
    /// 计算可见顺序中的移动目标。
    pub fn sidebar_move(
        &self,
        rows: String,
        index: u32,
        limit: Option<u32>,
    ) -> Result<String, String> {
        let rows: Vec<_> = parse(&rows)?;
        Ok(
            sidebar::compute_visual_move_targets(&rows, index as usize, limit.map(|n| n as usize))
                .unwrap_or_else(|code| json!({"errorCode":code}))
                .to_string(),
        )
    }
    /// 返回搜索匹配的原始行索引。
    pub fn sidebar_search(
        &self,
        rows: String,
        archived: bool,
        needle: String,
    ) -> Result<String, String> {
        let rows: Vec<_> = parse(&rows)?;
        Ok(json!(sidebar::search_sidebar_rows(&rows, archived, &needle)).to_string())
    }
    /// 替换线程当前已加载的全部搜索行。
    pub fn replace_find_rows(
        &mut self,
        thread: String,
        rows: String,
        complete: bool,
    ) -> Result<(), String> {
        self.index.replace(&thread, parse(&rows)?, complete);
        Ok(())
    }
    /// 按 UTF-16 单位返回各行命中区间。
    pub fn find_in_thread(&self, needle: String) -> String {
        json!(self.index.search(&needle)).to_string()
    }
    /// 确认命中行和修订号仍有效。
    pub fn is_current_hit(&self, row_key: String, revision: f64) -> bool {
        revision >= 0.0
            && revision <= 9007199254740991.0
            && revision.fract() == 0.0
            && self.index.is_current(&find::Hit {
                row_key,
                revision: revision as u64,
                start_utf16: 0,
                end_utf16: 0,
            })
    }
    /// 清除失效订阅的实时字段，仅保留显示数据。
    pub fn sanitized_display(&self) -> String {
        self.core
            .session
            .as_ref()
            .map(|s| areal_client_core::sanitize_session_display(&json!({"snapshot":s.snapshot}))["snapshot"].to_string())
            .unwrap_or_else(|| "null".into())
    }
}

#[cfg(test)]
mod vectors;
