use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

const UNKNOWN_NOGIT_HASH: &str = "unknown-nogit";

/// 与 scripts/package.py::is_source_input_path 保持严格一致的编译期输入判定。
fn is_source_input_path(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    if path.ends_with(".rs")
        || path.ends_with("Cargo.toml")
        || path.ends_with("Cargo.lock")
        || path == "rust-toolchain.toml"
        || path == "Makefile"
        || path == "core/host/src/schedule_store/schema.sql"
        || path == "skills/native-swarm/SKILL.md"
        || matches!(path, ".cargo/config" | ".cargo/config.toml")
        || (path.starts_with("schemas/") && path.ends_with(".json"))
        || (path.starts_with("upstream/schemas/") && path.ends_with(".json"))
        || path.starts_with("clients/cli/")
        || path.starts_with("clients/tui/")
        || path.starts_with("clients/client-core/")
        || path.starts_with("clients/client-transport/")
        || path.starts_with("clients/gui/packages/workbench/assets/")
        || path.starts_with("core/host/assets/")
        || matches!(
            path,
            "scripts/install.py"
                | "scripts/prepare-runtime-shell.py"
                | "scripts/verification.py"
                | "scripts/core-cache.py"
        )
    {
        return true;
    }
    (path.starts_with("core/") || path.starts_with("runtime/"))
        && !(path == "AGENTS.md" || path.ends_with("/AGENTS.md"))
        && (path.ends_with(".py")
            || path.ends_with(".js")
            || path.ends_with(".md")
            || path.ends_with(".txt")
            || path.ends_with(".json")
            || path.ends_with(".sql"))
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn gitless_input_hash() -> String {
    std::env::var("AREAL_SOURCE_INPUT_HASH")
        .ok()
        .filter(|value| is_hex64(value))
        .unwrap_or_else(|| UNKNOWN_NOGIT_HASH.to_owned())
}

fn git_output(root: &Path, args: &[&str]) -> Option<String> {
    Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
}

/// 仅当 CARGO_MANIFEST_DIR 位于仓库 core/server 且上两级目录具备 workspace 标记与同根 .git 时，
/// 才认定为本仓 git 工作树；拆包 cargo package 或去 .git Docker 上下文不向上漫游父目录。
fn detect_git_workspace_root(manifest_dir: &Path) -> Option<PathBuf> {
    let parent = manifest_dir.parent()?;
    if manifest_dir.file_name().and_then(|name| name.to_str()) != Some("server")
        || parent.file_name().and_then(|name| name.to_str()) != Some("core")
    {
        return None;
    }
    let root = parent.parent()?.to_path_buf();
    let workspace_toml = fs::read_to_string(root.join("Cargo.toml")).ok()?;
    if !workspace_toml
        .lines()
        .any(|line| line.trim() == "[workspace]")
    {
        return None;
    }
    let toplevel = git_output(&root, &["rev-parse", "--show-toplevel"])?;
    let toplevel = toplevel.trim();
    if toplevel.is_empty() {
        return None;
    }
    let root_canon = fs::canonicalize(&root).ok()?;
    let toplevel_canon = fs::canonicalize(toplevel).ok()?;
    if root_canon != toplevel_canon {
        return None;
    }
    Some(root)
}

fn main() {
    let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    println!("cargo:rerun-if-env-changed=AREAL_BUILD_REVISION");
    println!("cargo:rerun-if-env-changed=AREAL_BUILD_DIRTY");
    println!("cargo:rerun-if-env-changed=AREAL_SOURCE_INPUT_HASH");

    let git_root = detect_git_workspace_root(&manifest_dir);
    let git_trimmed = |args: &[&str]| {
        git_root
            .as_deref()
            .and_then(|root| git_output(root, args))
            .map(|value| value.trim().to_owned())
    };

    // 兼容 worktree、分支切换及源码包；无 git 工作树时使用显式校验哈希或 unknown-nogit。
    if let Some(root) = git_root.as_deref() {
        for item in ["HEAD", "index"] {
            if let Some(path) = git_trimmed(&["rev-parse", "--git-path", item]) {
                println!("cargo:rerun-if-changed={}", root.join(path).display());
            }
        }
        if let Some(reference) = git_trimmed(&["symbolic-ref", "-q", "HEAD"])
            && let Some(path) = git_trimmed(&["rev-parse", "--git-path", &reference])
        {
            println!("cargo:rerun-if-changed={}", root.join(path).display());
        }
    }

    let input_hash = match git_root.as_deref().and_then(|root| {
        git_output(
            root,
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
        )
        .map(|files| (root, files))
    }) {
        Some((root, files)) => {
            let mut inputs = files
                .split('\0')
                .filter(|path| is_source_input_path(path) && root.join(path).is_file())
                .collect::<Vec<_>>();
            inputs.sort_unstable();
            inputs.dedup();
            if inputs.is_empty() {
                gitless_input_hash()
            } else {
                let mut input_hasher = Sha256::new();
                for path in inputs {
                    let full_path = root.join(path);
                    println!("cargo:rerun-if-changed={}", full_path.display());
                    input_hasher.update(path.as_bytes());
                    input_hasher.update([0]);
                    input_hasher.update(fs::read(&full_path).expect("build input readable"));
                    input_hasher.update([0]);
                }
                format!("{:x}", input_hasher.finalize())
            }
        }
        None => gitless_input_hash(),
    };
    println!("cargo:rustc-env=AREAL_BUILD_INPUT_HASH={input_hash}");

    let revision = std::env::var("AREAL_BUILD_REVISION")
        .ok()
        .filter(|s| s.len() >= 7 && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .or_else(|| git_trimmed(&["rev-parse", "HEAD"]))
        .unwrap_or_else(|| "unknown".into());
    let dirty = std::env::var("AREAL_BUILD_DIRTY")
        .ok()
        .filter(|s| matches!(s.as_str(), "true" | "false" | "unknown"))
        .or_else(|| {
            git_trimmed(&["status", "--porcelain", "--untracked-files=no"])
                .map(|s| (!s.is_empty()).to_string())
        })
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=AREAL_BUILD_REVISION={revision}");
    println!("cargo:rustc-env=AREAL_BUILD_DIRTY={dirty}");
}
