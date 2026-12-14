use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::{io::Read, os::unix::fs::OpenOptionsExt, path::PathBuf};

// 入口仅接收本次系统面板的选择，不向脚本提供按任意路径读取的能力。
pub fn prepare(paths: Vec<PathBuf>) -> Result<String, String> {
    let mut remaining = 16 * 1024 * 1024;
    if paths.len() > 16 {
        return Err("Select up to 16 files".into());
    }
    let mut uploads = vec![];
    for path in paths {
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Invalid file name")?;
        if path.canonicalize().ok().as_ref() != Some(&path) {
            return Err("Choose the original file, not a link".into());
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
            .map_err(|_| "Cannot read selected file")?;
        let meta = file
            .metadata()
            .map_err(|_| "Cannot inspect selected file")?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > remaining {
            return Err("Select regular nonempty files up to 16 MiB in total".into());
        }
        let mut bytes = Vec::new();
        file.take(meta.len() + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Read failed")?;
        if bytes.len() as u64 != meta.len() {
            return Err("File changed during selection".into());
        }
        remaining -= meta.len();
        let (kind, mime) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            ("image", "image/png")
        } else if bytes.starts_with(&[255, 216, 255]) {
            ("image", "image/jpeg")
        } else if bytes.starts_with(b"%PDF-") {
            ("file", "application/pdf")
        } else if std::str::from_utf8(&bytes).is_ok() {
            ("file", "text/plain")
        } else {
            return Err("Unsupported attachment type".into());
        };
        let chunks: Vec<_> = bytes.chunks(262144).map(|c| STANDARD.encode(c)).collect();
        uploads.push(
            json!({"name":name,"type":kind,"mimeType":mime,"sizeBytes":meta.len(),"chunks":chunks}),
        );
    }
    Ok(json!(uploads).to_string())
}
