use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::{io::Read, os::unix::fs::OpenOptionsExt, path::PathBuf};

const FILE_LIMIT: u64 = 16 * 1024 * 1024;
const BATCH_LIMIT: u64 = 64 * 1024 * 1024;

// 入口仅接收本次系统面板的选择，不向脚本提供按任意路径读取的能力。
pub fn prepare(paths: Vec<PathBuf>) -> Result<String, String> {
    let mut remaining = BATCH_LIMIT;
    if paths.len() > 16 {
        return Err("Select up to 16 files".into());
    }
    let mut uploads = vec![];
    for path in paths {
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Invalid file name")?;
        let target = path
            .canonicalize()
            .map_err(|_| "Cannot resolve selected file")?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(target)
            .map_err(|_| "Cannot read selected file")?;
        let meta = file
            .metadata()
            .map_err(|_| "Cannot inspect selected file")?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > FILE_LIMIT {
            return Err("Select regular nonempty files up to 16 MiB each".into());
        }
        if meta.len() > remaining {
            return Err("Select up to 64 MiB in total".into());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
        file.take(meta.len() + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Read failed")?;
        if bytes.len() as u64 != meta.len() {
            return Err("File changed during selection".into());
        }
        remaining -= meta.len();
        let (kind, mime) = classify(&bytes).ok_or("Unsupported attachment type")?;
        let chunks: Vec<_> = bytes.chunks(262144).map(|c| STANDARD.encode(c)).collect();
        uploads.push(
            json!({"name":name,"type":kind,"mimeType":mime,"sizeBytes":meta.len(),"chunks":chunks}),
        );
    }
    Ok(serde_json::Value::Array(uploads).to_string())
}

// 与 Core 的 desktop/media.rs::validate_media 保持一致。扩展名不能证明内容类型。
fn classify(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image", "image/png"))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("image", "image/jpeg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("image", "image/gif"))
    } else if bytes.starts_with(b"RIFF") {
        match bytes.get(8..12)? {
            b"WEBP" => Some(("image", "image/webp")),
            b"WAVE" => Some(("audio", "audio/wav")),
            _ => None,
        }
    } else if bytes.starts_with(b"ID3")
        || (bytes.first() == Some(&0xff) && bytes.get(1).is_some_and(|b| b & 0xe0 == 0xe0))
    {
        Some(("audio", "audio/mpeg"))
    } else if bytes.starts_with(b"%PDF-") {
        Some(("file", "application/pdf"))
    } else {
        let text = std::str::from_utf8(bytes).ok()?;
        if text.starts_with("SQLite format 3")
            || text.starts_with("Rar!")
            || bytes.get(257..262) == Some(b"ustar")
            || text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
        {
            return None;
        }
        Some(("file", "text/plain"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn signatures_match_core() {
        for (bytes, kind, mime) in [
            (&b"GIF87a"[..], "image", "image/gif"),
            (b"GIF89a", "image", "image/gif"),
            (b"RIFF0000WEBP", "image", "image/webp"),
            (b"RIFF0000WAVE", "audio", "audio/wav"),
            (b"ID3", "audio", "audio/mpeg"),
            (b"\xff\xfb", "audio", "audio/mpeg"),
            (b"\xff\xd8\xff", "image", "image/jpeg"),
            (b"%PDF-1.4", "file", "application/pdf"),
            ("中文\n".as_bytes(), "file", "text/plain"),
        ] {
            assert_eq!(classify(bytes), Some((kind, mime)));
        }
        for bytes in [
            &b"PK\x03\x04docx"[..],
            b"\xd0\xcf\x11\xe0",
            b"text\0",
            b"RIFF0000AVI ",
            b"\xff",
        ] {
            assert_eq!(classify(bytes), None);
        }
    }

    #[test]
    fn selection_limits_apply_per_file_and_follow_regular_links() {
        let dir = std::env::temp_dir().join(format!("areal-nsh-upload-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let first = dir.join("first.gif");
        let second = dir.join("second.gif");
        let link = dir.join("alias.gif");
        symlink(&first, &link).unwrap();
        assert!(prepare(vec![link.clone()]).is_err());
        assert!(prepare(vec![dir.clone()]).is_err());
        fs::write(&first, b"").unwrap();
        assert!(prepare(vec![first.clone()]).is_err());
        fs::write(&first, b"GIF89a").unwrap();
        let file = fs::OpenOptions::new().write(true).open(&first).unwrap();
        file.set_len(10 * 1024 * 1024).unwrap();
        fs::copy(&first, &second).unwrap();
        let batch = prepare(vec![link, second]).unwrap();
        assert_eq!(batch.matches("image/gif").count(), 2);
        assert!(batch.contains("alias.gif"));
        file.set_len(FILE_LIMIT + 1).unwrap();
        assert!(prepare(vec![first]).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
