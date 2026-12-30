//! `areal-nsh-native`：连接 NSH TSX 与纯 Rust 共享内核 `areal-client-core` 的薄绑定层。
//! 本地控制连接持有原生父身份，窗口只使用单次票据。

use areal_client_core::{ReceiptOutcome, SessionClientCore, SessionFreshness};
mod projection;
use areal_client_core::{command, find, recovery, sidebar};
use nsh_base::text_view::{Document, MarkdownOptions, MarkdownStream, Parser};
use nsh_core::prelude::*;
use projection::Projection;
use serde_json::{Value, json};
mod assets;
mod auth;
mod browser;
mod browser_slot;
mod mode_a;
mod stream;
mod updater;
mod uploads;
fn parse<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, String> {
    serde_json::from_str(raw).map_err(|_| "Invalid bridge input".into())
}
fn encode<T: serde::Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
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
impl Default for MarkdownDocument {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl MarkdownDocument {
    /// 创建空文档。
    pub fn new() -> Self {
        Self {
            stream: MarkdownStream::new(Parser::new().options(MarkdownOptions {
                streaming: true,
                ..Default::default()
            })),
            text: String::new(),
        }
    }
    /// 完整文本按普通 Markdown 解析，保留终态未闭合的字面标记。
    pub fn update(&mut self, source: String) -> Document {
        self.text = source;
        Parser::new().markdown(&self.text)
    }
    /// 仅将新增后缀跨桥传入，MarkdownStream 自行复用已稳定的块。
    pub fn append(&mut self, suffix: String) -> Document {
        self.text.push_str(&suffix);
        // 0.11.1 只接受完整 SharedString，直接从切片构造 Arc，省去临时 String。
        self.stream
            .update(std::sync::Arc::<str>::from(self.text.as_str()))
    }
}

#[native_module("areal-nsh-native")]
fn native(registry: &mut Registry) {
    registry.class::<SessionBridge>();
    registry.class::<MarkdownDocument>();
    registry.class::<mode_a::ModeAWindow>();
}

/// 暴露给 NSH TSX 的纯状态机桥接类，内部委托给 `areal_client_core::SessionClientCore`。
#[class]
pub struct SessionBridge {
    core: Projection,
    index: find::ThreadIndex,
}

impl Default for SessionBridge {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl SessionBridge {
    /// 创建一个空的会话状态机实例。
    pub fn new() -> Self {
        Self {
            core: Projection::default(),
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
        self.core.install_session(
            parse(&identity_json)?,
            parse(&access_json)?,
            parse(&snapshot_json)?,
        );
        Ok(())
    }

    /// 合入 Host 推送的 `session.updated` / `session.invalidated` 事件，返回声明式副作用 JSON。
    pub fn apply_event(&mut self, event_json: String) -> Result<String, String> {
        encode(&self.core.apply_event(parse(&event_json)?))
    }

    /// 读取当前历史游标与本地代次。
    #[getter]
    pub fn history_state_json(&self) -> String {
        stream::state(&self.core).to_string()
    }

    /// 安装订阅行基线。
    pub fn install_commit_rows(&mut self, generation: u32, rows: String) -> Result<(), String> {
        self.core
            .install_commit_rows(generation.into(), parse(&rows)?)
            .map_err(str::to_owned)
    }

    /// 翻页后按当前序号同步行键。
    pub fn reconcile_commit_rows(&mut self, generation: u32, rows: String) -> Result<(), String> {
        self.core
            .reconcile_commit_rows(generation.into(), parse(&rows)?)
            .map_err(str::to_owned)
    }

    /// 按代次和序号入队，返回需立即发布的批次。
    pub fn enqueue_commit(&mut self, delta: String) -> Result<String, String> {
        Ok(json!(self.core.enqueue_commit(parse(&delta)?)?).to_string())
    }

    /// 定时器只可冲刷本代。
    pub fn flush_commits(&mut self, generation: u32) -> Result<String, String> {
        Ok(json!(self.core.flush_commits(generation.into())?).to_string())
    }

    /// 原子应用事件并生成投影增量。
    pub fn apply_stream_event(&mut self, event: String) -> Result<String, String> {
        stream::apply(&mut self.core, parse(&event)?)
    }

    /// 按原请求代次校验并接续历史条目正文。
    pub fn apply_history_fragment(&mut self, request: String, page: String) -> Result<(), String> {
        self.core
            .apply_history_fragment(&parse(&request)?, parse(&page)?)
            .map_err(str::to_owned)
    }

    /// 校验并前置合入历史分页响应。
    pub fn apply_history_page(&mut self, page_json: String) -> Result<String, String> {
        let effects = self
            .core
            .apply_history_page(parse(&page_json)?)
            .map_err(|e| e.to_owned())?;
        encode(&effects)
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
        encode(&self.core.on_transport_lost(reason))
    }

    /// 重连后为全部 `UNKNOWN` 提交生成只读回执核查副作用。
    pub fn on_connected(&self) -> Result<String, String> {
        encode(&self.core.on_connected())
    }

    /// 用 Host 权威回执结算原提交；若用户已继续编辑草稿则不触发误清草稿。
    pub fn settle_submission_receipt(
        &mut self,
        request_id: String,
        outcome_json: String,
        current_draft_revision: u32,
    ) -> Result<String, String> {
        encode(&self.core.settle_submission_receipt(
            &request_id,
            parse(&outcome_json)?,
            u64::from(current_draft_revision),
        ))
    }

    /// 导出可持久化的提交账本 JSON（用于客户端重启恢复）。
    pub fn export_ledger_json(&self) -> Result<String, String> {
        encode(&self.core.submissions)
    }

    /// 模拟或执行重启恢复：还原账本并将残留 `InFlight` 收敛为 `UNKNOWN`。
    pub fn restore_ledger_json(&mut self, ledger_json: String) -> Result<(), String> {
        self.core.submissions =
            SessionClientCore::restore_with_ledger(parse(&ledger_json)?).submissions;
        Ok(())
    }

    /// 当前有界会话快照 JSON。
    #[getter]
    pub fn snapshot_json(&self) -> String {
        self.core
            .projected_snapshot()
            .and_then(|s| encode(&s).ok())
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
        self.core
            .shell
            .install_snapshot(parse(&identity_json)?, parse(&view_json)?)
            .map_err(|e| e.to_string())
    }

    /// 合入 `shell.updated` 增量，严格校验连接/代际/序号连续性。
    pub fn apply_shell_delta(
        &mut self,
        identity_json: String,
        delta_json: String,
    ) -> Result<bool, String> {
        self.core
            .shell
            .apply_delta(parse(&identity_json)?, parse(&delta_json)?)
            .map_err(|e| e.to_string())
    }

    /// 导出当前壳层项目列表 JSON，供侧栏渲染多项目/线程摘要。
    #[getter]
    pub fn shell_projects_json(&self) -> String {
        self.core
            .shell
            .view
            .as_ref()
            .and_then(|v| encode(&v.projects).ok())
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

    /// 在挂载前保留唯一浏览器视图及其数据存储策略。
    pub fn browser_pre_register_slot(config: String) -> Result<bool, String> {
        browser_slot::register(config).map(|()| true)
    }
    /// 释放匹配的视图代际并取消未完成请求。
    pub fn browser_release_slot(token: String, generation: f64) {
        browser_slot::release(token, generation)
    }
    /// 在 AppKit 主队列按请求标识、视图代际及期限执行浏览器操作。
    pub async fn browser_slot_command(request: String) -> Result<String, String> {
        browser_slot::command(request).await
    }

    /// 后台核验本代 JPEG/PNG，返回含 CSS viewport 的帧头，像素由调用方按订阅生命周期持有。
    pub async fn browser_frame(bytes: Vec<u8>, subscription: String, last: f64) -> Option<String> {
        browser::frame(bytes, subscription, last).await
    }

    /// 仅允许本机设置控制请求，不回传包含请求参数的错误信息。
    pub async fn local_settings(
        host: String,
        generation: String,
        connection: String,
        method: String,
        params: String,
    ) -> Result<String, String> {
        auth::settings(host, generation, connection, method, params).await
    }

    /// 发现同用户 Host 并无状态签发本次连接的单次票据。
    pub async fn connect_host() -> Result<String, String> {
        auth::connect().await
    }

    /// 仅在原生主连接协商完成后绑定限域资源。
    pub fn confirm_surface_parent(handle: String, connection: String) -> bool {
        auth::confirm(&handle, connection)
    }

    /// 关闭本次桌面票据的控制连接，Host 同步撤销派生授权。
    pub fn release_native_parent(handle: String) {
        auth::release_parent(&handle);
    }

    /// 普通退出只解绑当前桌面。
    pub async fn quit_host(request: String) -> bool {
        auth::close_parents();
        auth::lifecycle::quit(request).await
    }

    /// 仅对 NSH 自有 standalone Host 执行 ifIdle 停机、对账、释放锁和单次重启。
    pub async fn restart_host_when_idle(
        request: String,
        host: String,
        generation: String,
    ) -> String {
        auth::lifecycle::restart_when_idle(request, host, generation).await
    }
    /// 只读观察外部拥有者发起的停机，绝不转交控制权限。
    pub async fn observe_host_stop(generation: String) -> String {
        auth::lifecycle::observe(generation).await
    }

    /// 只允许对当前独立应用更新，开发宿主和测试助手没有安装目标。
    pub fn installed_bundle_path() -> Result<Option<String>, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(updater::installed_bundle(&exe)
            .and_then(std::path::Path::to_str)
            .map(str::to_owned))
    }

    /// 离线扫描占用目标应用包路径的进程（基于 macOS libproc proc_pidpath）。
    pub fn check_bundle_holders(bundle_path: String) -> Result<String, String> {
        updater::check_bundle_holders(&bundle_path)
    }

    /// 严格校验待激活应用包的 macOS codesign 签名。
    pub fn verify_bundle_codesign(bundle_path: String) -> Result<String, String> {
        updater::verify_bundle_codesign(&bundle_path)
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
        (0.0..=9007199254740991.0).contains(&revision)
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
        self.core.projected_snapshot()
            .map(|snapshot| areal_client_core::sanitize_session_display(&json!({"snapshot":snapshot}))["snapshot"].to_string())
            .unwrap_or_else(|| "null".into())
    }
    /// 仅打开固定的通知面板，不向通用外链开放系统设置协议。
    pub async fn open_notification_settings() -> bool {
        if !cfg!(target_os = "macos") || !matches!(Self::installed_bundle_path(), Ok(Some(_))) {
            return false;
        }
        let (sender, result) = futures_channel::oneshot::channel();
        if std::thread::Builder::new()
            .spawn(move || {
                let opened = std::process::Command::new("/usr/bin/open")
                    .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
                    .output()
                    .is_ok_and(|out| out.status.success());
                let _ = sender.send(opened);
            })
            .is_err()
        {
            return false;
        }
        result.await.unwrap_or(false)
    }

    /// 只读探测 macOS 屏幕录制与辅助功能权限状态（不触发系统弹窗）。
    pub fn check_macos_permissions() -> String {
        #[cfg(target_os = "macos")]
        let (screen, ax) = {
            #[link(name = "CoreGraphics", kind = "framework")]
            unsafe extern "C" {
                fn CGPreflightScreenCaptureAccess() -> bool;
            }
            #[link(name = "ApplicationServices", kind = "framework")]
            unsafe extern "C" {
                fn AXIsProcessTrusted() -> bool;
            }
            unsafe { (CGPreflightScreenCaptureAccess(), AXIsProcessTrusted()) }
        };
        #[cfg(not(target_os = "macos"))]
        let (screen, ax) = (false, false);
        json!({"screenAccess": screen, "accessibility": ax}).to_string()
    }
}

#[cfg(test)]
mod vectors;

#[test]
fn streaming_markdown_repairs_only_the_live_tail() {
    for (open, close, visible) in [
        ("**bold", "**", "bold"),
        ("`code", "`", "code"),
        ("```rs\nexample", "\n```", "example"),
    ] {
        let mut doc = MarkdownDocument::new();
        assert_eq!(doc.append(open.into()).plain_text().trim(), visible);
        let complete = format!("{open}{close}");
        assert_eq!(doc.append(close.into()), Parser::new().markdown(&complete));
        assert_eq!(doc.update(open.into()), Parser::new().markdown(open));
    }
}
