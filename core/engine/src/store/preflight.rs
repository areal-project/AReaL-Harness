//! 在创建派生目录、清理临时文件和修复会话之前识别不支持的持久化格式。
use super::*;
use std::os::unix::fs::OpenOptionsExt;

#[derive(Deserialize)]
struct VersionHeader {
    version: u64,
}

#[derive(Deserialize)]
struct SessionHeader {
    version: u64,
    thread: ThreadHeader,
}

#[derive(Deserialize)]
struct ThreadHeader {
    conversation: Option<ConversationHeader>,
}

#[derive(Deserialize)]
struct ConversationHeader {
    kind: String,
}

pub(super) fn check_header(bytes: &[u8], path: &Path) -> Result<()> {
    let (version, kind) = match serde_json::from_slice::<SessionHeader>(bytes) {
        Ok(header) => (
            Some(header.version),
            header.thread.conversation.map(|c| c.kind),
        ),
        Err(_) => {
            // 新版正文可能连字段类型也变了。版本和受限角色独立判定，其余损坏仍由加载器隔离。
            let version = serde_json::from_slice::<VersionHeader>(bytes)
                .ok()
                .map(|h| h.version);
            let kind = serde_json::from_slice::<serde_json::Value>(bytes)
                .ok()
                .and_then(|raw| {
                    raw.pointer("/thread/conversation/kind")?
                        .as_str()
                        .map(str::to_owned)
                });
            (version, kind)
        }
    };
    if version.is_some_and(|v| v > u64::from(STATE_VERSION)) {
        return Err(UnsupportedSessionVersion(format!(
            "unsupported or inconsistent session: {}",
            path.display()
        ))
        .into());
    }
    if let Some(kind) = kind
        && !matches!(kind.as_str(), "fork" | "side")
    {
        return Err(UnsupportedSessionVersion(format!(
            "unsupported conversation kind '{kind}': {}",
            path.display()
        ))
        .into());
    }
    Ok(())
}

pub(super) fn check_sessions(root: &Path, limits: &crate::Limits) -> Result<usize> {
    let mut read = 0usize;
    let cached = lazy::preflight_hits(root, limits);
    let prefix = format!(r#"{{"version":{STATE_VERSION},"#);
    for entry in std::fs::read_dir(root)? {
        let path = entry?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        // 与恢复路径一致，单条不可读记录留给原隔离逻辑。
        let Ok(mut file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
        else {
            continue;
        };
        let Ok(meta) = file.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        if limits.max_history_bytes > 0 && meta.len() > limits.max_history_bytes as u64 {
            return Err(HistoryLimitExceeded(format!(
                "stored thread exceeds configured history limit: {}",
                path.display()
            ))
            .into());
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        // 命中只复用已验证的普通会话身份，仍核对事实版本。字段重排或版本变化走完整检查。
        if cached(&path) {
            if file.by_ref().take(64).read_to_end(&mut bytes).is_err() {
                continue;
            }
            if bytes.starts_with(prefix.as_bytes()) {
                read = read.saturating_add(bytes.len());
                continue;
            }
        }
        if file.read_to_end(&mut bytes).is_ok() {
            read = read.saturating_add(bytes.len());
            check_header(&bytes, &path)?;
        }
    }
    Ok(read)
}
