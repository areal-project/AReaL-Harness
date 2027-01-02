//! NSH 的本地系统能力、Markdown 和 Host 传输桥。
//! 本地控制连接持有原生父身份，窗口只使用单次票据。

use nsh_base::text_view::{Document, MarkdownOptions, MarkdownStream, Parser};
use nsh_core::prelude::*;
use serde_json::json;
mod auth;
mod browser_slot;
mod updater;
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
impl Default for MarkdownDocument {
    fn default() -> Self {
        Self::new()
    }
}

fn markdown_options(streaming: bool) -> MarkdownOptions {
    MarkdownOptions {
        math: true,
        alerts: true,
        streaming,
        ..Default::default()
    }
}

#[class]
impl MarkdownDocument {
    /// 创建空文档。
    pub fn new() -> Self {
        Self {
            stream: MarkdownStream::new(Parser::new().options(markdown_options(true))),
            text: String::new(),
        }
    }
    /// 完整文本按普通 Markdown 解析，保留终态未闭合的字面标记。
    pub fn update(&mut self, source: String) -> Document {
        self.text = source;
        Parser::new()
            .options(markdown_options(false))
            .markdown(&self.text)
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
}

/// 只暴露原生能力，会话状态由 client-ts 管理。
#[class]
pub struct SessionBridge;

impl Default for SessionBridge {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl SessionBridge {
    /// 创建无状态原生桥。
    pub fn new() -> Self {
        Self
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

    /// 仅在原生主连接协商完成后绑定 Host 控制连接。
    pub fn confirm_native_parent(handle: String, connection: String) -> bool {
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

#[test]
fn markdown_document_enables_math_and_alerts() {
    use nsh_base::text_view::{Alert, Block, Inline};

    let inline_math = "Energy $E = mc^2$ holds.";
    let block_math = "$$\n\\sum_{i=1}^n i\n$$";
    let note_alert = "> [!NOTE]\n> Keep isolation intact.";
    let warning_alert = "> [!WARNING]\n> Check receipts before retry.";

    let mut streamed = MarkdownDocument::new();
    let inline_doc = streamed.append(inline_math.into());
    assert!(matches!(
        inline_doc.blocks.first(),
        Some(Block::Paragraph { content: inlines, .. })
            if inlines
                .iter()
                .any(|inline| matches!(inline, Inline::Math { tex } if tex == "E = mc^2"))
    ));

    let mut full = MarkdownDocument::new();
    let math_doc = full.update(block_math.into());
    assert!(matches!(
        math_doc.blocks.first(),
        Some(Block::Math { tex }) if tex.contains("\\sum_{i=1}^n i")
    ));

    let mut alert_stream = MarkdownDocument::new();
    let note_doc = alert_stream.append(note_alert.into());
    assert!(matches!(
        note_doc.blocks.first(),
        Some(Block::Blockquote {
            alert: Some(Alert::Note),
            ..
        })
    ));

    let warning_doc = full.update(warning_alert.into());
    assert!(matches!(
        warning_doc.blocks.first(),
        Some(Block::Blockquote {
            alert: Some(Alert::Warning),
            ..
        })
    ));
}
