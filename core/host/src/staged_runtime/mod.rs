//! 只在显式试运行时从完整发行包登记候选。缓存仅保存内容，选择权属于服务 home。
mod bundle;
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use bundle::{EXE, RES};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
};

const CACHE: &str = "AREAL_STAGED_RUNTIME_CACHE";
const CHANNEL: &str = "AREAL_STAGED_RUNTIME_CHANNEL";
const SELECTOR: &str = "runtime-selector.json";
static ACTIVE: OnceLock<Runtime> = OnceLock::new();

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct Candidate {
    version: String,
    digest: String,
}

impl Candidate {
    fn validate(&self, channel: &str) -> Result<Version> {
        let version = Version::parse(&self.version)?;
        ensure!(
            matches!(channel, "dev" | "beta" | "stable")
                && (channel != "stable" || version.pre.is_empty()),
            "invalid runtime channel"
        );
        ensure!(
            self.digest.len() == 64
                && self
                    .digest
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "invalid runtime digest"
        );
        Ok(version)
    }
}
type Selector = BTreeMap<String, Candidate>;

fn decide(old: Option<&Candidate>, new: Option<&Candidate>, channel: &str) -> Result<Candidate> {
    let Some(new) = new else {
        let old = old.context("no staged runtime for this channel")?;
        old.validate(channel)?;
        return Ok(old.clone());
    };
    let v = new.validate(channel)?;
    // 同版本保留首个已提交的构建，不能用摘要或 build metadata 做版本排序。
    if let Some(old) = old
        && !v.cmp_precedence(&old.validate(channel)?).is_gt()
    {
        return Ok(old.clone());
    }
    Ok(new.clone())
}

fn eligible(home: &Path) -> Result<()> {
    ensure!(
        crate::ServiceInstallation::status(home)?["installed"] == false,
        "installed service owns runtime"
    );
    ensure!(
        !crate::server::updates::restart_pending(home)?,
        "pending Host update"
    );
    Ok(())
}

fn lease_path(cache: &Path, home: &Path, candidate: &Candidate) -> PathBuf {
    let hash = storage::digest(home.as_os_str().as_encoded_bytes());
    cache
        .join("leases")
        .join(&candidate.digest)
        .join(format!("{hash}.lease"))
}

struct Runtime {
    root: PathBuf,
    candidate: Candidate,
    _lease: File,
}

fn lease(cache: &Path, home: &Path, candidate: Candidate, register: bool) -> Result<Runtime> {
    let root = cache.join(&candidate.digest);
    let path = lease_path(cache, home, &candidate);
    let dir = path.parent().unwrap();
    if register {
        storage::private_dir(&cache.join("leases"))?;
        storage::private_dir(dir)?;
        if !path.try_exists()? {
            storage::write(&path, &candidate)?;
        }
    }
    storage::check_private_dir(dir)?;
    ensure!(dir.canonicalize()? == dir, "invalid lease directory");
    let file = storage::open_private(&path, false)?;
    fs2::FileExt::try_lock_shared(&file)?;
    ensure!(
        storage::read::<Candidate>(&path)? == candidate,
        "invalid runtime lease"
    );
    ensure!(
        !cache.join("revoked").join(&candidate.digest).try_exists()?,
        "revoked runtime"
    );
    bundle::verify(&root, &candidate)?;
    Ok(Runtime {
        root,
        candidate,
        _lease: file,
    })
}

/// S1 只预览。持久引用即使暂时没有进程持锁也保留，包括 exec 窗口及启动中断。
pub fn runtime_gc_preview(cache: &Path) -> Result<Vec<String>> {
    storage::check_private_dir(cache)?;
    let mut result = vec![];
    for entry in fs::read_dir(cache)? {
        let item = entry?;
        let digest = item.file_name().to_string_lossy().to_string();
        if digest.len() != 64
            || !digest.bytes().all(|v| v.is_ascii_hexdigit())
            || !item.file_type()?.is_dir()
        {
            continue;
        }
        let dir = cache.join("leases").join(&digest);
        if !dir.try_exists()?
            || (storage::check_private_dir(&dir).is_ok() && fs::read_dir(dir)?.next().is_none())
        {
            result.push(digest);
        }
    }
    Ok(result)
}

fn choose(
    cache: &Path,
    home: &Path,
    channel: &str,
    new: Option<&Candidate>,
    register: bool,
) -> Result<Runtime> {
    eligible(home)?;
    let path = home.join(SELECTOR);
    let mut entries = storage::read_optional::<Selector>(&path)?.unwrap_or_default();
    let selected = decide(entries.get(channel), new, channel)?;
    let runtime = lease(cache, home, selected.clone(), register)?;
    if entries.get(channel) != Some(&selected) {
        ensure!(register, "unregistered runtime");
        entries.insert(channel.into(), selected);
        storage::write(&path, &entries)?;
    }
    Ok(runtime)
}

fn cache_channel() -> Result<Option<(PathBuf, String)>> {
    let Some(value) = std::env::var_os(CACHE) else {
        return Ok(None);
    };
    let path = PathBuf::from(value);
    ensure!(path.is_absolute(), "runtime cache must be absolute");
    storage::private_dir(&path)?;
    let channel = std::env::var(CHANNEL).unwrap_or_else(|_| "stable".into());
    Ok(Some((path.canonicalize()?, channel)))
}

#[cfg(target_os = "macos")]
fn signed(path: &Path, core: bool) -> Result<()> {
    let mut cmd = Command::new("/usr/bin/codesign");
    cmd.args(["--verify", "--strict"]);
    if core {
        cmd.args([
            "-R",
            "=anchor apple generic and identifier \"org.areal.harness.core\"",
        ]);
    } else {
        cmd.arg("--deep");
    }
    ensure!(
        cmd.arg(path).output()?.status.success(),
        "runtime signature verification failed"
    );
    Ok(())
}

fn authenticate(resources: &Path, candidate: &Candidate) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        signed(
            resources
                .parent()
                .and_then(Path::parent)
                .context("missing app root")?,
            false,
        )?;
        signed(&resources.join("areal-core/bin/areal"), true)?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = resources;
    if !cfg!(target_os = "macos") || std::env::var_os("AREAL_STAGED_RUNTIME_SHA256").is_some() {
        ensure!(
            std::env::var("AREAL_STAGED_RUNTIME_SHA256")? == candidate.digest,
            "untrusted runtime digest"
        );
    }
    Ok(())
}

/// 返回受控缓存中的内容标识，调用方不能提供任意可执行路径。
pub async fn prepare_staged_runtime(
    options: &crate::RunOptions,
    desktop: bool,
) -> Result<Option<String>> {
    let Some((cache, channel)) = cache_channel()? else {
        return Ok(None);
    };
    let home = storage::prepare_host_home(&options.home)?;
    let exe = std::env::current_exe()?.canonicalize()?;
    if exe.starts_with(&cache) {
        return Ok(None);
    }
    eligible(&home)?;
    let new = if exe.ends_with(EXE) {
        let resources = exe.ancestors().nth(3).context("invalid runtime path")?;
        ensure!(!cache.starts_with(resources), "nested runtime cache");
        Some(bundle::stage(
            &cache,
            resources,
            env!("CARGO_PKG_VERSION"),
            |entry| authenticate(resources, entry),
        )?)
    } else {
        None
    };
    let _lock = crate::service_run::acquire_host_lock(&home, desktop)
        .await?
        .context("Host already running")?;
    let runtime = choose(&cache, &home, &channel, new.as_ref(), true)?;

    #[cfg(target_os = "macos")]
    signed(&runtime.root.join(EXE), true)?;
    Ok(Some(runtime.candidate.digest))
}

/// 直接调用 host run 时原位 exec，保留原 PID、参数和 fd 3。
pub async fn stage_host_launch(options: &crate::RunOptions, desktop: bool) -> Result<()> {
    let Some(digest) = prepare_staged_runtime(options, desktop).await? else {
        return Ok(());
    };
    let (cache, _) = cache_channel()?.context("missing runtime cache")?;
    let target = cache.join(digest).join(EXE);
    Err(Command::new(target)
        .args(std::env::args_os().skip(1))
        .exec()
        .into())
}

pub(crate) fn activate(home: &Path, managed: bool) -> Result<()> {
    if managed {
        return Ok(());
    }
    let Some((cache, channel)) = cache_channel()? else {
        return Ok(());
    };
    let runtime = choose(&cache, home, &channel, None, false)?;
    ensure!(
        runtime.root.join(EXE) == std::env::current_exe()?.canonicalize()?
            && runtime.candidate.version == env!("CARGO_PKG_VERSION"),
        "staged runtime changed"
    );
    ensure!(ACTIVE.set(runtime).is_ok(), "runtime already active");
    Ok(())
}

pub(crate) fn digest() -> Option<&'static str> {
    ACTIVE.get().map(|v| v.candidate.digest.as_str())
}

pub(crate) fn resources() -> Option<PathBuf> {
    ACTIVE.get().map(|v| v.root.join(RES))
}

pub(crate) fn verify_group(group: &str) -> Result<()> {
    if let Some(runtime) = ACTIVE.get() {
        bundle::verify_group(&runtime.root, &runtime.candidate, group)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
