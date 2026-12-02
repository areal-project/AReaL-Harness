mod import;
pub use import::{ImportKind, ImportedEntry, ImportedSelection, import_selection};
mod delivery;
mod images;
pub mod search;

use areal_runtime_protocol::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use rustix::fs::{self, AtFlags, Mode, OFlags};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Component, Path},
};

fn invalid(message: &str) -> Error {
    Error::new(ErrorCode::InvalidArgument, message)
}
fn conflict() -> Error {
    Error::new(
        ErrorCode::Conflict,
        "file changed or patch is not uniquely applicable",
    )
}
fn io(error: impl Into<std::io::Error>) -> Error {
    let error = error.into();
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => ErrorCode::NotFound,
        std::io::ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
        std::io::ErrorKind::AlreadyExists => ErrorCode::Conflict,
        std::io::ErrorKind::Interrupted => ErrorCode::Unavailable,
        _ => ErrorCode::InvalidArgument,
    };
    Error::new(code, format!("filesystem operation failed: {error}"))
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn regular(file: &File) -> Result<()> {
    let metadata = file.metadata().map_err(io)?;
    if !metadata.is_file() {
        return Err(invalid("expected a regular file"));
    }
    if metadata.len() > MAX_EDIT_FILE as u64 {
        return Err(Error::new(
            ErrorCode::ResourceExhausted,
            "file exceeds 8 MiB",
        ));
    }
    Ok(())
}
fn read(parent: &File, name: &str) -> Result<(Vec<u8>, u32)> {
    use std::os::unix::fs::MetadataExt;
    let file: File = rustix::io::retry_on_intr(|| {
        fs::openat(
            parent,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
    })
    .map_err(io)?
    .into();
    regular(&file)?;
    let metadata = file.metadata().map_err(io)?;
    // Hard links make unrelated paths share content and are not part of this provider contract.
    if metadata.nlink() != 1 {
        return Err(invalid("hard-linked files are not supported"));
    }
    let mut bytes = Vec::new();
    file.take(MAX_EDIT_FILE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io)?;
    if bytes.len() > MAX_EDIT_FILE {
        return Err(Error::new(
            ErrorCode::ResourceExhausted,
            "file exceeds 8 MiB",
        ));
    }
    Ok((bytes, metadata.mode() & 0o777))
}
fn directory(parent: &File, name: &str) -> Result<File> {
    // 打开已有对象没有写入副作用；只重试被信号打断的系统调用，不重放文件操作。
    Ok(rustix::io::retry_on_intr(|| {
        fs::openat(
            parent,
            name,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
    })
    .map_err(io)?
    .into())
}

/// Authorization is supplied by the Runtime's mandatory OS sandbox. Descriptor
/// traversal additionally rejects symlinks instead of checking then following them.
pub fn execute(request: FileHelperRequest) -> Result<Value> {
    let root: File = rustix::io::retry_on_intr(|| {
        fs::open(
            &request.root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
    })
    .map_err(io)?
    .into();
    let path = request.command.path().to_owned();
    if path.contains('\0')
        || path.len() > 4096
        || Path::new(&path).is_absolute()
        || path.split('/').any(|p| p == "." || p == "..")
    {
        return Err(invalid("expected a relative path without dot components"));
    }
    let parts: Vec<_> = Path::new(&path)
        .components()
        .map(|p| match p {
            Component::Normal(name) => name.to_str().ok_or_else(|| invalid("path must be UTF-8")),
            _ => Err(invalid("invalid path")),
        })
        .collect::<Result<_>>()?;
    let create_parents = matches!(request.command, FileCommand::StageFileChunk { .. });
    let mut parent = root;
    for part in parts.iter().take(parts.len().saturating_sub(1)) {
        if create_parents {
            match fs::mkdirat(&parent, *part, Mode::from_bits_truncate(0o755)) {
                Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                Err(error) => return Err(io(error)),
            }
        }
        parent = directory(&parent, part)?;
    }
    let name = parts.last().copied().unwrap_or(".");
    match request.command {
        FileCommand::ReadImage { options, .. } => {
            let (bytes, _) = read(&parent, name)?;
            images::read(bytes, options)
        }
        FileCommand::Read {
            offset, max_bytes, ..
        }
        | FileCommand::ReadForHistory {
            offset, max_bytes, ..
        } => {
            if max_bytes == 0 || max_bytes > MAX_FILE_CHUNK {
                return Err(invalid("maxBytes must be 1..65536"));
            }
            let (bytes, mode) = read(&parent, name)?;
            let begin = usize::try_from(offset)
                .unwrap_or(usize::MAX)
                .min(bytes.len());
            let end = begin.saturating_add(max_bytes).min(bytes.len());
            Ok(
                json!({"dataBase64":STANDARD.encode(&bytes[begin..end]),"sha256":hash(&bytes),"size":bytes.len(),"nextOffset":end,"eof":end==bytes.len(),"executable":mode & 0o111 != 0}),
            )
        }
        FileCommand::Stat { .. } => {
            let stat = fs::statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(io)?;
            Ok(json!({"kind":kind(fs::FileType::from_raw_mode(stat.st_mode)),"size":stat.st_size}))
        }
        FileCommand::List { after, limit, .. } => {
            if limit == 0 || limit > 256 {
                return Err(invalid("list limit must be 1..256"));
            }
            let dir = directory(&parent, name)?;
            let mut entries = Vec::new();
            for entry in fs::Dir::read_from(&dir).map_err(io)? {
                let entry = entry.map_err(io)?;
                let name = entry
                    .file_name()
                    .to_str()
                    .map_err(|_| invalid("directory contains non-UTF-8 names"))?;
                if name == "." || name == ".." {
                    continue;
                }
                if entries.len() >= 4096 {
                    return Err(Error::new(
                        ErrorCode::ResourceExhausted,
                        "directory exceeds 4096 entries",
                    ));
                }
                entries.push((name.to_owned(), kind(entry.file_type())));
            }
            entries.sort_unstable();
            entries.retain(|(name, _)| after.as_ref().is_none_or(|after| name > after));
            let total = entries.len();
            let mut page = Vec::new();
            let mut bytes = 0;
            for (name, kind) in entries.into_iter().take(limit) {
                let entry = json!({"name":name,"kind":kind});
                let length = serde_json::to_vec(&entry).unwrap().len();
                if bytes + length > MAX_FILE_CHUNK / 2 {
                    break;
                }
                bytes += length;
                page.push(entry);
            }
            let cursor = if page.len() < total {
                page.last().map(|entry| entry["name"].clone())
            } else {
                None
            };
            Ok(json!({"entries":page,"nextCursor":cursor}))
        }
        FileCommand::Search {
            pattern,
            glob,
            context,
            limit,
            ..
        } => {
            let stat = fs::statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(io)?;
            if fs::FileType::from_raw_mode(stat.st_mode) == fs::FileType::Symlink {
                return Err(invalid("search path cannot be a symlink"));
            }
            search::execute_scoped(&request.root, &path, pattern, glob, context, limit)
                .map_err(|message| invalid(&message))
        }
        FileCommand::Write {
            data_base64,
            expected,
            ..
        } => {
            if data_base64.len() > MAX_FILE_CHUNK.div_ceil(3) * 4 {
                return Err(invalid("write exceeds 16 KiB"));
            }
            let bytes = STANDARD
                .decode(data_base64)
                .map_err(|_| invalid("invalid base64"))?;
            if bytes.len() > MAX_FILE_CHUNK {
                return Err(invalid("write exceeds 16 KiB"));
            }
            replace(&parent, name, &bytes, &expected)
        }
        command @ (FileCommand::StageFileChunk { .. }
        | FileCommand::CommitFile { .. }
        | FileCommand::RemoveFile { .. }) => delivery::execute(&parent, name, command),
        FileCommand::ApplyPatch {
            old_text,
            new_text,
            expected_sha256,
            ..
        } => apply_patches(
            &parent,
            name,
            vec![TextPatch { old_text, new_text }],
            expected_sha256,
        ),
        FileCommand::ApplyPatches {
            patches,
            expected_sha256,
            ..
        } => apply_patches(&parent, name, patches, expected_sha256),
    }
}

// 单条协议保留兼容入口；两种请求共享校验、匹配和条件写入，避免语义漂移。
fn apply_patches(
    parent: &File,
    name: &str,
    patches: Vec<TextPatch>,
    expected_sha256: String,
) -> Result<Value> {
    if patches.is_empty() || patches.len() > 32 {
        return Err(invalid("patches must contain 1..32 replacements"));
    }
    let (bytes, _) = read(parent, name)?;
    if hash(&bytes) != expected_sha256 {
        return Err(conflict());
    }
    let mut text = std::str::from_utf8(&bytes)
        .map_err(|_| invalid("patch requires UTF-8"))?
        .to_owned();
    for (index, patch) in patches.into_iter().enumerate() {
        if patch.old_text.is_empty() || patch.old_text.len() + patch.new_text.len() > MAX_FILE_CHUNK
        {
            return Err(invalid("each patch must be nonempty and at most 64 KiB"));
        }
        let first = text.find(&patch.old_text);
        if first.is_none() || first != text.rfind(&patch.old_text) {
            // 给出失败项和原因，避免模型把原子回滚误判为部分成功后重复编辑。
            let reason = if first.is_none() {
                "was not found"
            } else {
                "matched more than once; include surrounding context"
            };
            let mut error = Error::new(
                ErrorCode::Conflict,
                format!("patch {}: oldText {reason}; no changes written", index + 1),
            );
            if first.is_none() {
                let (diagnostic, hint) = patch_newline_diagnostic(&text, &patch.old_text, index);
                error.message.push_str(&hint);
                error.details = Some(diagnostic);
            }
            return Err(error);
        }
        text = text.replacen(&patch.old_text, &patch.new_text, 1);
    }
    if text.len() > MAX_EDIT_FILE {
        return Err(invalid("patched file exceeds 8 MiB"));
    }
    replace(
        parent,
        name,
        text.as_bytes(),
        &ExpectedFile::Sha256 {
            value: expected_sha256,
        },
    )
}

fn line_endings(text: &str) -> &'static str {
    let bytes = text.as_bytes();
    let (mut lf, mut crlf, mut bare_cr) = (false, false, false);
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            if index > 0 && bytes[index - 1] == b'\r' {
                crlf = true;
            } else {
                lf = true;
            }
        } else if *byte == b'\r' && bytes.get(index + 1) != Some(&b'\n') {
            bare_cr = true;
        }
    }
    match (lf, crlf, bare_cr) {
        (false, false, false) => "none",
        (true, false, false) => "lf",
        (false, true, false) => "crlf",
        (false, false, true) => "bareCr",
        _ => "mixed",
    }
}

fn patch_newline_diagnostic(source: &str, old_text: &str, prior_patches: usize) -> (Value, String) {
    // 归一化仅用于解释失败，不提供替换文本或改变精确匹配与条件写入。
    let source_line_endings = line_endings(source);
    let old_text_line_endings = line_endings(old_text);
    let normalized_source = source.replace("\r\n", "\n");
    let normalized_old = old_text.replace("\r\n", "\n");
    let first = normalized_source.find(&normalized_old);
    let normalized_match = match first {
        None => "none",
        Some(_) if first == normalized_source.rfind(&normalized_old) => "unique",
        Some(_) => "multiple",
    };
    let (basis, position_label) = if prior_patches == 0 {
        ("checkedFileSnapshot", "the SHA-checked file snapshot")
    } else {
        (
            "inMemoryAfterPriorPatches",
            "the in-memory state after earlier patches, not the unchanged disk file",
        )
    };
    let mut diagnostic = json!({
        "kind":"patchTextNotFound",
        "patchIndex":prior_patches + 1,
        "sourceLineEndings":source_line_endings,
        "oldTextLineEndings":old_text_line_endings,
        "normalization":"crlfToLf",
        "normalizedMatch":normalized_match,
        "positionBasis":basis,
        "priorPatchesAppliedInMemory":prior_patches,
        "changesWritten":false,
    });
    let comparison = if normalized_match == "unique" {
        // CRLF→LF 保留 LF 数量；行号属于比较缓冲区，不能冒充已落盘位置。
        let line = normalized_source[..first.unwrap()]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count()
            + 1;
        diagnostic["candidateStartLine1"] = json!(line);
        format!("has one candidate at line {line} in {position_label}")
    } else if normalized_match == "multiple" {
        "still has multiple candidates; include more exact surrounding context".into()
    } else {
        "has no candidate; line-ending normalization does not explain this mismatch".into()
    };
    let mut hint = format!(
        "; line endings: compared source={}, oldText={}; CRLF-to-LF comparison {comparison}. Re-read the unchanged file and rebuild exact ordered patches; no normalized replacement was applied",
        source_line_endings, old_text_line_endings,
    );
    if normalized_match == "none" {
        let trim_lines = |text: &str| {
            let mut value = String::with_capacity(text.len());
            for line in text.split_inclusive('\n') {
                let body = line.strip_suffix('\n').unwrap_or(line);
                value.push_str(body.trim_end_matches(|c| c == ' ' || c == '\t'));
                if line.ends_with('\n') {
                    value.push('\n');
                }
            }
            value
        };
        let trimmed_source = trim_lines(&normalized_source);
        let trimmed_old = trim_lines(&normalized_old);
        if trimmed_source != normalized_source || trimmed_old != normalized_old {
            // 仅比较行尾 ASCII 空格/制表符；不忽略缩进、行内空白或 Unicode 字符。
            let first = (!trimmed_old.is_empty())
                .then(|| trimmed_source.find(&trimmed_old))
                .flatten();
            let comparison = match first {
                None if trimmed_old.is_empty() => "emptyAfterTrim",
                None => "none",
                Some(_) if first == trimmed_source.rfind(&trimmed_old) => "unique",
                Some(_) => "multiple",
            };
            let mut whitespace = json!({"normalization":"crlfToLfThenTrimLineEndSpaceTab",
                "normalizedMatch":comparison,"positionBasis":basis,"changesWritten":false});
            if comparison == "unique" {
                let line = trimmed_source[..first.unwrap()]
                    .bytes()
                    .filter(|byte| *byte == b'\n')
                    .count()
                    + 1;
                whitespace["candidateStartLine1"] = json!(line);
                hint.push_str(&format!("; after also ignoring line-end ASCII spaces/tabs, one diagnostic candidate begins at line {line} in {position_label}; exact text must still be re-read"));
            } else {
                hint.push_str(&format!("; line-end ASCII space/tab diagnostic comparison={comparison}; no replacement was applied"));
            }
            diagnostic["trailingWhitespaceComparison"] = whitespace;
        }
    }
    (diagnostic, hint)
}

fn kind(kind: fs::FileType) -> &'static str {
    match kind {
        fs::FileType::RegularFile => "file",
        fs::FileType::Directory => "directory",
        fs::FileType::Symlink => "symlink",
        _ => "other",
    }
}
fn expected(parent: &File, name: &str, expectation: &ExpectedFile) -> Result<u32> {
    match expectation {
        ExpectedFile::Absent => match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
            Err(rustix::io::Errno::NOENT) => Ok(0o600),
            Ok(_) => Err(conflict()),
            Err(error) => Err(io(error)),
        },
        ExpectedFile::Sha256 { value } => {
            let (bytes, mode) = read(parent, name)?;
            if value.len() != 64 || hash(&bytes) != *value {
                return Err(conflict());
            }
            Ok(mode)
        }
    }
}
fn replace(parent: &File, name: &str, bytes: &[u8], expectation: &ExpectedFile) -> Result<Value> {
    let mode = expected(parent, name, expectation)?;
    let temporary = format!(".areal-{}.tmp", uuid::Uuid::new_v4());
    let mode = Mode::from_bits_truncate(mode as _);
    let mut file: File = fs::openat(
        parent,
        temporary.as_str(),
        OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        mode,
    )
    .map_err(io)?
    .into();
    let result = (|| {
        file.write_all(bytes).map_err(io)?;
        fs::fchmod(&file, mode).map_err(io)?;
        file.sync_all().map_err(io)?;
        expected(parent, name, expectation)?;
        if matches!(expectation, ExpectedFile::Absent) {
            // linkat creates without replacing a concurrently-created destination.
            fs::linkat(parent, temporary.as_str(), parent, name, AtFlags::empty()).map_err(io)?;
            fs::unlinkat(parent, temporary.as_str(), AtFlags::empty()).map_err(|_| {
                Error::new(
                    ErrorCode::Unavailable,
                    "file created but staging link cleanup failed; inspect before retrying",
                )
            })?;
        } else {
            fs::renameat(parent, temporary.as_str(), parent, name).map_err(io)?;
        }
        parent.sync_all().map_err(|_| {
            Error::new(
                ErrorCode::Unavailable,
                "file replaced but directory sync failed; outcome requires inspection",
            )
        })?;
        Ok(json!({"sha256":hash(bytes),"size":bytes.len()}))
    })();
    let _ = fs::unlinkat(parent, temporary.as_str(), AtFlags::empty());
    result
}
