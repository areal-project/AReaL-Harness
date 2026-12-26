//! 只在显式试运行时从完整发行包登记候选。缓存仅保存内容，选择权属于服务 home。
mod bundle;
mod signature;
mod update;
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
pub(crate) use update::Upgrade;
pub use update::{stage_update, verify_runtime};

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

fn channel_version(channel: &str, value: &str) -> Result<Version> {
    let version = Version::parse(value)?;
    ensure!(
        match channel {
            "dev" => true,
            "stable" => version.pre.is_empty(),
            "beta" => version.pre.is_empty() || version.pre.as_str().starts_with("beta."),
            _ => false,
        },
        "invalid runtime channel"
    );
    Ok(version)
}

impl Candidate {
    fn validate(&self, channel: &str) -> Result<Version> {
        let version = channel_version(channel, &self.version)?;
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

pub(crate) fn eligible(home: &Path) -> Result<()> {
    eligible_with_lease(home, None)
}
fn eligible_with_lease(home: &Path, lease: Option<&File>) -> Result<()> {
    if areal_local_service::inventory::tracked(home)? {
        areal_local_service::inventory::load(home)?;
    }
    ensure!(
        crate::ServiceInstallation::status(home)?["installed"] == false,
        "installed service owns runtime"
    );
    if crate::server::updates::unsettled_update(home)? {
        let lease = lease.context("pending Host update")?;
        ensure!(
            crate::server::updates::historical_locked(home, lease)?,
            "pending Host update"
        );
    }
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

fn check_revocation(cache: &Path, candidate: &Candidate) -> Result<()> {
    match cache
        .join("revoked")
        .join(&candidate.digest)
        .symlink_metadata()
    {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
        Ok(_) => anyhow::bail!("revoked runtime"),
    }
}

fn lease(cache: &Path, home: &Path, candidate: Candidate, register: bool) -> Result<Runtime> {
    check_revocation(cache, &candidate)?;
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
        if let Some(rest) = digest.strip_prefix("staging.")
            && let Some((pid, suffix)) = rest.split_once('.')
            && !suffix.is_empty()
            && let Ok(pid) = pid.parse::<i32>()
            && pid > 0
            && item.file_type()?.is_dir()
        {
            // 仅探测进程是否存在，权限不明或 PID 复用时保留。
            if unsafe { libc::kill(pid, 0) } == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                result.push(digest);
            }
            continue;
        }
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
    choose_eligible(cache, home, channel, new, register)
}

fn choose_eligible(
    cache: &Path,
    home: &Path,
    channel: &str,
    new: Option<&Candidate>,
    register: bool,
) -> Result<Runtime> {
    let path = home.join(SELECTOR);
    let mut entries = storage::read_optional::<Selector>(&path)?.unwrap_or_default();
    let selected = decide(entries.get(channel), new, channel)?;
    let runtime = lease(cache, home, selected.clone(), register)?;
    bundle::verify(&runtime.root, &selected)?;
    if entries.get(channel) != Some(&selected) {
        ensure!(register, "unregistered runtime");
        entries.insert(channel.into(), selected);
        storage::write(&path, &entries)?;
    }
    Ok(runtime)
}

fn require_platform(os: &str) -> Result<()> {
    ensure!(os == "macos", "staged runtime requires macOS");
    Ok(())
}

fn cache_channel() -> Result<Option<(PathBuf, String)>> {
    let Some(value) = std::env::var_os(CACHE) else {
        return Ok(None);
    };
    require_platform(std::env::consts::OS)?;
    let path = PathBuf::from(value);
    ensure!(path.is_absolute(), "runtime cache must be absolute");
    storage::private_dir(&path)?;
    let channel = std::env::var(CHANNEL)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "stable".into());
    Ok(Some((path.canonicalize()?, channel)))
}

#[derive(Debug, PartialEq)]
pub enum StageLaunch {
    Disabled,
    AlreadyRunning,
    Selected(String),
}

async fn register(cache: &Path, home: &Path, channel: &str, exe: &Path) -> Result<StageLaunch> {
    let Some(lock) = crate::service_run::acquire_host_lock(home, false).await? else {
        return Ok(StageLaunch::AlreadyRunning);
    };
    if let Some(upgrade) = crate::server::updates::controlled_start(home)? {
        let runtime = upgrade.recover(cache, home, channel)?;
        if exe != runtime.root.join(EXE) {
            signature::staged(&runtime.root, &signature::team(exe).await?).await?;
        }
        storage::check_lock_identity(&lock, &home.join("host.lock"))?;
        return Ok(StageLaunch::Selected(runtime.candidate.digest));
    }
    eligible_with_lease(home, Some(&lock))?;
    let entries = storage::read_optional::<Selector>(&home.join(SELECTOR))?.unwrap_or_default();
    let old = entries.get(channel);
    let version = env!("CARGO_PKG_VERSION");

    // 已缓存的入口只参与选择，不能把没有外层签名的缓存重新当成发行包。
    let cached = exe
        .strip_prefix(cache)
        .ok()
        .and_then(|p| p.iter().next())
        .is_some_and(|dir| cache.join(dir).join(EXE) == exe);
    let source = if exe.ends_with(EXE) && !cached {
        channel_version(channel, version)?;
        let resources = exe.ancestors().nth(3).context("invalid runtime path")?;
        ensure!(!cache.starts_with(resources), "nested runtime cache");
        Some((resources, bundle::inspect(resources, version)?))
    } else {
        None
    };
    let selected = decide(old, source.as_ref().map(|(_, v)| &v.candidate), channel)?;
    check_revocation(cache, &selected)?;
    let target = cache.join(&selected.digest).join(EXE);
    if exe == target {
        return Ok(StageLaunch::Selected(selected.digest));
    }
    let team = signature::team(exe).await?;
    if let Some((resources, inventory)) = source
        && selected == inventory.candidate
    {
        if let Some(pin) = std::env::var_os("AREAL_STAGED_RUNTIME_SHA256") {
            ensure!(pin == selected.digest.as_str(), "untrusted runtime digest");
        }
        signature::source(resources, &team).await?;
        // 持锁引用须跨过发布窗口，避免预览将刚发布的目录误报为无主。
        storage::check_lock_identity(&lock, &home.join("host.lock"))?;
        let _lease = lease(cache, home, selected.clone(), true)?;
        bundle::stage(cache, resources, inventory)?;
    }
    signature::staged(&cache.join(&selected.digest), &team).await?;
    storage::check_lock_identity(&lock, &home.join("host.lock"))?;
    eligible_with_lease(home, Some(&lock))?;
    let runtime = choose_eligible(cache, home, channel, Some(&selected), true)?;
    Ok(StageLaunch::Selected(runtime.candidate.digest))
}

/// 返回受控缓存中的内容标识，调用方不能提供任意可执行路径。
pub async fn prepare_staged_runtime(options: &crate::RunOptions) -> Result<StageLaunch> {
    let Some((cache, channel)) = cache_channel()? else {
        return Ok(StageLaunch::Disabled);
    };
    let home = storage::prepare_host_home(&options.home)?;
    register(
        &cache,
        &home,
        &channel,
        &std::env::current_exe()?.canonicalize()?,
    )
    .await
}

/// 直接调用 host run 时原位 exec，保留原 PID、参数和 fd 3。
pub fn stage_host_launch(plan: StageLaunch) -> Result<Option<crate::HostExit>> {
    let digest = match plan {
        StageLaunch::Disabled => return Ok(None),
        StageLaunch::AlreadyRunning => return Ok(Some(crate::HostExit::AlreadyRunning)),
        StageLaunch::Selected(digest) => digest,
    };
    let (cache, channel) = cache_channel()?.context("missing runtime cache")?;
    let home = storage::prepare_host_home(&crate::RunOptions::current()?.home)?;
    let runtime = if let Some(upgrade) = crate::server::updates::controlled_start(&home)? {
        upgrade.recover(&cache, &home, &channel)?
    } else {
        let selected = storage::read::<Selector>(&home.join(SELECTOR))?
            .remove(&channel)
            .context("missing runtime selector")?;
        selected.validate(&channel)?;
        eligible(&home)?;
        lease(&cache, &home, selected, false)?
    };
    ensure!(runtime.candidate.digest == digest, "staged runtime changed");
    let target = runtime.root.join(EXE);
    if std::env::current_exe()?.canonicalize()? == target {
        return Ok(None);
    }
    bundle::verify_group(&runtime.root, &runtime.candidate, "areal-core/bin/areal")?;
    Err(Command::new(target)
        .args(std::env::args_os().skip(1))
        .exec()
        .into())
}

pub(crate) fn activate(home: &Path, managed: bool, lock: &File) -> Result<bool> {
    if managed {
        return Ok(false);
    }
    if let Some(upgrade) = crate::server::updates::controlled_start(home)? {
        upgrade.activate(home)?;
        return Ok(true);
    }
    ensure!(
        std::env::var_os(crate::service_run::CONTROLLED_UPDATE).is_none(),
        "missing controlled runtime evidence"
    );
    let Some((cache, channel)) = cache_channel()? else {
        return Ok(false);
    };
    eligible_with_lease(home, Some(lock))?;
    let runtime = choose_eligible(&cache, home, &channel, None, false)?;
    ensure!(
        runtime.root.join(EXE) == std::env::current_exe()?.canonicalize()?
            && runtime.candidate.version == env!("CARGO_PKG_VERSION"),
        "staged runtime changed"
    );
    ensure!(ACTIVE.set(runtime).is_ok(), "runtime already active");
    Ok(false)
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

#[cfg(test)]
pub(crate) fn fixture_upgrade(home: &Path) -> Upgrade {
    let cache = home.join("cache");
    storage::private_dir(&cache).unwrap();
    let resources = tests::fixture(&home.join("App.app"));
    let candidate = bundle::stage(
        &cache,
        &resources,
        bundle::inspect(&resources, "1.2.3").unwrap(),
    )
    .unwrap();
    lease(&cache, home, candidate.clone(), true).unwrap();
    storage::write(&home.join(SELECTOR), &Selector::new()).unwrap();
    update::publish_offer(home, "stable", candidate.clone()).unwrap();
    assert_eq!(
        update::publish_offer(home, "stable", candidate.clone()).unwrap()["bundleDigest"],
        candidate.digest
    );
    assert!(Upgrade::read_offer(home, cache.clone(), "stable".into(), "1.2.4").is_err());
    Upgrade::read_offer(home, cache, "stable".into(), "1.2.3").unwrap()
}

#[cfg(test)]
pub(crate) async fn exercise_reentry(home: &Path, exe: &Path) {
    let cache = home.join("cache");
    let upgrade = crate::server::updates::controlled_start(home)
        .unwrap()
        .unwrap();
    assert!(upgrade.recover(&cache, home, "beta").is_err());
    let runtime = upgrade.select(home, exe, "1.2.3").unwrap();
    assert_eq!(
        register(&cache, home, "stable", exe).await.unwrap(),
        StageLaunch::Selected(runtime.candidate.digest)
    );
}
