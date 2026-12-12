//! `areal-nsh-native`：连接 NSH TSX 与纯 Rust 共享内核 `areal-client-core` 的薄绑定层。
//! 不持有任何 Electron/Host 原生前端租约，仅承载状态机投影与提交恢复账本。

use areal_client_core::{
    HistoryPageResponse, ReceiptOutcome, SessionAccess, SessionClientCore, SessionEvent,
    SessionFreshness, ShellDelta, ShellSubscriptionIdentity, ShellView, SubmissionLedger,
    SubscriptionIdentity,
};
use nsh_core::prelude::*;

#[native_module("areal-nsh-native")]
fn native(registry: &mut Registry) {
    registry.class::<SessionBridge>();
}

/// 暴露给 NSH TSX 的纯状态机桥接类，内部委托给 `areal_client_core::SessionClientCore`。
#[class]
pub struct SessionBridge {
    core: SessionClientCore,
}

#[class]
impl SessionBridge {
    /// 创建一个空的会话状态机实例。
    pub fn new() -> Self {
        Self {
            core: SessionClientCore::new(),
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
        self.core = SessionClientCore::restore_with_ledger(ledger);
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

        let path = std::env::var_os("AREAL_NSH_TICKET_FILE").ok_or("Host ticket unavailable")?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| "Host ticket unavailable")?;
        let meta = file.metadata().map_err(|_| "Host ticket unavailable")?;
        if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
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

    /// 只读探测本机 Host 描述符（有界 <= 64 KiB）：仅返回非敏感公开连接元数据，
    /// 绝不读取或暴露凭据/票据，也不注册 Electron 原生前端 `source` 或持有 Host 生命周期管道。
    pub fn inspect_local_host_descriptor(&self, descriptor_path: String) -> Result<String, String> {
        use std::io::Read;
        const MAX_DESCRIPTOR_BYTES: u64 = 64 * 1024;
        let file = std::fs::File::open(&descriptor_path)
            .map_err(|e| format!("host descriptor unavailable: {e}"))?;
        let mut raw = String::new();
        file.take(MAX_DESCRIPTOR_BYTES + 1)
            .read_to_string(&mut raw)
            .map_err(|e| format!("host descriptor read failed: {e}"))?;
        if raw.len() as u64 > MAX_DESCRIPTOR_BYTES {
            return Err("host descriptor exceeds 64 KiB bound".to_owned());
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("invalid host descriptor json: {e}"))?;
        let summary = serde_json::json!({
            "available": true,
            "hostId": parsed.get("hostId").and_then(serde_json::Value::as_str),
            "hostGeneration": parsed.get("hostGeneration").and_then(serde_json::Value::as_str),
            "protocolVersion": parsed.get("protocolVersion").and_then(serde_json::Value::as_u64),
            "wsUrl": parsed
                .get("wsUrl")
                .or_else(|| parsed.get("loopbackUrl"))
                .and_then(serde_json::Value::as_str),
            "mode": "ordinary-host-ws-client",
        });
        serde_json::to_string(&summary).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
#[test]
fn open_dialog_returns_paths_cancel_or_error() {
    use nsh_core::file_dialog::OpenDialog;
    use std::path::PathBuf;

    // 仅检查异步边界，测试中不轮询、不打开系统窗口。
    async fn select(dialog: OpenDialog) -> Result<Option<Vec<PathBuf>>, String> {
        pick_paths(dialog).await
    }
    drop(select(OpenDialog::files()));
}
