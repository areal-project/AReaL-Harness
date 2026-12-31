use super::*;
use ignore::gitignore::GitignoreBuilder;
use rustix::fs::{Mode, OFlags, mkdirat, openat};
use sha2::{Digest, Sha256};
use std::os::unix::fs::MetadataExt;

const FILE_LIMIT: usize = 4 * 1024 * 1024;
const TOTAL_LIMIT: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 200;

pub(super) fn permitted(path: &str) -> bool {
    !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            let name = part.to_ascii_lowercase();
            !matches!(
                name.as_str(),
                "" | "."
                    | ".."
                    | ".git"
                    | ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".kube"
                    | ".npmrc"
                    | ".pypirc"
                    | ".netrc"
                    | ".git-credentials"
                    | "credentials"
                    | "credentials.json"
                    | "secrets.json"
                    | "id_rsa"
                    | "id_dsa"
                    | "id_ecdsa"
                    | "id_ed25519"
            ) && ![".key", ".pem", ".p12", ".pfx", ".jks", ".keystore"]
                .iter()
                .any(|ext| name.ends_with(ext))
        })
}

// Resolve relative to pinned directories. No link can be swapped in between
// checking a parent and opening a descendant. CREATE | EXCL is create_new(true).
fn open_relative(root: &Path, path: &str, create: bool) -> Result<File> {
    ensure!(permitted(path), "unsafe include path");
    let flags = OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::RDONLY;
    let mut dir = rustix::fs::open(root, flags, Mode::empty())?;
    let mut components = path.split('/').peekable();
    while let Some(part) = components.next() {
        if components.peek().is_none() {
            let access = if create {
                OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY
            } else {
                OFlags::RDONLY
            };
            let file = File::from(openat(
                &dir,
                part,
                access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::from_raw_mode(0o600),
            )?);
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.nlink() == 1 && meta.len() <= FILE_LIMIT as u64,
                "unsafe include file"
            );
            return Ok(file);
        }
        if create {
            match mkdirat(&dir, part, Mode::from_raw_mode(0o700)) {
                Ok(()) | Err(rustix::io::Errno::EXIST) => (),
                Err(e) => return Err(e.into()),
            }
        }
        dir = openat(&dir, part, flags, Mode::empty())?;
    }
    bail!("missing include filename")
}

fn bytes(root: &Path, path: &str) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    open_relative(root, path, false)?
        .take(FILE_LIMIT as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= FILE_LIMIT, "include exceeds limit");
    Ok(data)
}

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

async fn copy_one(source: &Path, target: &Path, path: &str, budget: usize) -> Result<Value> {
    let data = bytes(source, path)?;
    ensure!(data.len() <= budget, "include exceeds total limit");
    // check-ignore uses the target's index (including tracked but absent files).
    ensure!(
        !git(target, &["check-ignore", "--", path], false)
            .await?
            .is_empty(),
        "not ignored"
    );
    ensure!(
        git(
            target,
            &[
                "--literal-pathspecs",
                "ls-files",
                "--cached",
                "-z",
                "--",
                path
            ],
            false
        )
        .await?
        .is_empty(),
        "tracked"
    );
    open_relative(target, path, true)?.write_all(&data)?;
    Ok(json!({"path":path,"sha256":digest(&data),"size":data.len()}))
}

pub(super) async fn copy(source: &Path, target: &Path) -> Result<(Vec<Value>, Vec<String>)> {
    let mut copied = Vec::new();
    let mut skipped = Vec::new();
    let manifest = ".worktreeinclude";
    if !source.join(manifest).try_exists()? {
        return Ok((copied, skipped));
    }
    let Ok(rules) = bytes(source, manifest).and_then(|b| Ok(String::from_utf8(b)?)) else {
        return Ok((copied, vec![manifest.into()]));
    };
    // Gitignore's parent walk prioritizes a child match over a later
    // directory rule. Apply manifest order across both types of matches.
    let mut builder = GitignoreBuilder::new(source);
    let mut order = std::collections::BTreeMap::new();
    for (i, line) in rules.lines().enumerate() {
        builder.add_line(None, line)?;
        order.insert(line.trim_end(), i);
    }
    let rules = builder.build()?;
    let mut remaining = TOTAL_LIMIT;
    let files = git(
        source,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
        ],
        false,
    )
    .await?;
    for path in files.split_terminator('\0') {
        let selected = Path::new(path)
            .ancestors()
            .filter(|p| !p.as_os_str().is_empty())
            .filter_map(|p| rules.matched(p, p != Path::new(path)).inner().copied())
            .max_by_key(|glob| order.get(glob.original()));
        if selected.is_none_or(|glob| glob.is_whitelist()) {
            continue;
        }
        if copied.len() < MAX_FILES
            && let Ok(entry) = copy_one(source, target, path, remaining).await
        {
            remaining -= entry["size"].as_u64().unwrap() as usize;
            copied.push(entry);
        } else if skipped.len() < MAX_FILES {
            skipped.push(path.to_owned());
        }
    }
    Ok((copied, skipped))
}

pub(super) fn changed(root: &Path, item: &Value) -> Result<bool> {
    let path = text(item, "path")?;
    match bytes(root, path) {
        Ok(data) => Ok(item["size"] != data.len() || item["sha256"] != digest(&data)),
        Err(e) if e.downcast_ref::<rustix::io::Errno>() == Some(&rustix::io::Errno::NOENT) => {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

pub(super) async fn clean(root: &Path, value: &Value) -> Result<()> {
    let mut verified = BTreeSet::new();
    for item in value["copiedFiles"].as_array().into_iter().flatten() {
        let path = text(item, "path")?;
        ensure!(!changed(root, item)?, "copied file modified");
        verified.insert(path);
    }
    for path in value["record"]["copied"].as_array().into_iter().flatten() {
        ensure!(
            path.as_str().is_some_and(|p| verified.contains(p)),
            "missing copied file digest"
        );
    }
    let ignored = git(
        root,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            ".",
            ":(exclude,glob)**/target/**",
            ":(exclude,glob)**/node_modules/**",
        ],
        false,
    )
    .await?;
    ensure!(
        ignored.split_terminator('\0').all(|p| verified.contains(p)),
        "worktree contains other ignored files"
    );
    Ok(())
}
