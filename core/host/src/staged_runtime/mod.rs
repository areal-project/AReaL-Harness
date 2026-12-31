//! 独立 Host 发行包按签名清单摘要暂存。选择权属于服务 home。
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

/// 在发行流水线中对已完成平台签名的独立目录封存，签名私钥只由打包进程持有。
pub fn seal_host_runtime(root: &Path, key: &ring::signature::Ed25519KeyPair) -> Result<String> {
    let root = root.canonicalize()?;
    bundle::seal(&root.join(RES), env!("CARGO_PKG_VERSION"), key)
}

const CACHE: &str = "AREAL_STAGED_RUNTIME_CACHE";
const CHANNEL: &str = "AREAL_STAGED_RUNTIME_CHANNEL";
const SELECTOR: &str = "runtime-selector.json";
static ACTIVE: OnceLock<Runtime> = OnceLock::new();

#[cfg(test)]
thread_local! {
    pub(crate) static ALLOW_TEST_ADHOC_CODESIGN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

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
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Selector {
    selection_revision: u64,
    channels: BTreeMap<String, Candidate>,
}
impl Selector {
    fn read(home: &Path) -> Result<Self> {
        let path = home.join(SELECTOR);
        let Some(value) = storage::read_optional::<serde_json::Value>(&path)? else {
            return Ok(Self::default());
        };
        if value.get("selection_revision").is_some() {
            return Ok(serde_json::from_value(value)?);
        }
        // 首次升级保留已选版本的下限。
        Ok(Self {
            selection_revision: 0,
            channels: serde_json::from_value(value)?,
        })
    }
    fn commit(&mut self, home: &Path, channel: &str, candidate: Candidate) -> Result<u64> {
        ensure!(
            decide(self.channels.get(channel), Some(&candidate), channel)? == candidate,
            "runtime rollback"
        );
        self.selection_revision = self
            .selection_revision
            .checked_add(1)
            .context("selection revision exhausted")?;
        self.channels.insert(channel.to_owned(), candidate);
        let bytes = serde_json::to_vec(self)?;
        areal_local_service::inventory::change(
            home,
            |v| {
                v.set_selector(&bytes);
                Ok(())
            },
            || storage::write_bytes(&home.join(SELECTOR), &bytes),
        )?;
        Ok(self.selection_revision)
    }
}

pub(crate) fn commit_upgrade(
    home: &Path,
    channel: &str,
    version: &str,
    digest: &str,
) -> Result<u64> {
    let mut selector = Selector::read(home)?;
    selector.commit(
        home,
        channel,
        Candidate {
            version: version.into(),
            digest: digest.into(),
        },
    )
}
pub(crate) fn check_selection(
    home: &Path,
    channel: &str,
    version: &str,
    digest: &str,
    revision: u64,
) -> Result<()> {
    let selector = Selector::read(home)?;
    ensure!(
        selector.selection_revision == revision
            && selector
                .channels
                .get(channel)
                .is_some_and(|c| c.version == version && c.digest == digest),
        "runtime selector changed"
    );
    Ok(())
}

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
    let mut entries = Selector::read(home)?;
    let selected = decide(entries.channels.get(channel), new, channel)?;
    let runtime = lease(cache, home, selected.clone(), register)?;
    bundle::verify(&runtime.root, &selected)?;
    if entries.channels.get(channel) != Some(&selected) {
        ensure!(register, "unregistered runtime");
        let _fences = if areal_local_service::inventory::tracked(home)? {
            areal_local_service::inventory::load(home)?.hold_all(home)?
        } else {
            vec![]
        };
        check_revocation(cache, &selected)?;
        entries.commit(home, channel, selected)?;
    }
    Ok(runtime)
}

fn require_platform(os: &str) -> Result<()> {
    ensure!(os == "macos", "staged runtime requires macOS");
    Ok(())
}

pub(crate) fn default_channel(version: &str) -> &'static str {
    if version.contains("-beta.") {
        "beta"
    } else {
        "stable"
    }
}

fn runtime_channel() -> String {
    std::env::var(CHANNEL)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default_channel(env!("CARGO_PKG_VERSION")).into())
}

fn cache_channel_for_version(home: &Path, target_version: &str) -> Result<(PathBuf, String)> {
    let channel = std::env::var(CHANNEL)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default_channel(target_version).into());
    let path = if let Some(value) = std::env::var_os(CACHE) {
        PathBuf::from(value)
    } else {
        home.join("runtime").join(&channel)
    };
    channel_version(&channel, target_version)?;
    require_platform(std::env::consts::OS)?;
    ensure!(path.is_absolute(), "runtime cache must be absolute");
    storage::private_dir(&path)?;
    ensure!(path.canonicalize()? == path, "runtime cache alias");
    Ok((path, channel))
}

fn cache_channel(home: &Path) -> Result<Option<(PathBuf, String)>> {
    let channel = runtime_channel();
    let path = if let Some(value) = std::env::var_os(CACHE) {
        PathBuf::from(value)
    } else {
        let cache = home.join("runtime").join(&channel);
        if !std::env::current_exe()?.ends_with(EXE) && !cache.try_exists()? {
            return Ok(None);
        }
        cache
    };
    channel_version(&channel, env!("CARGO_PKG_VERSION"))?;
    require_platform(std::env::consts::OS)?;
    ensure!(path.is_absolute(), "runtime cache must be absolute");
    storage::private_dir(&path)?;
    ensure!(path.canonicalize()? == path, "runtime cache alias");
    Ok(Some((path, channel)))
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
    if areal_local_service::inventory::tracked(home)? {
        crate::server::lifecycle_v2::check_home(home, &lock)?;
    }
    eligible_with_lease(home, Some(&lock))?;
    let entries = Selector::read(home)?;
    let old = entries.channels.get(channel);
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
    if crate::server::updates::handoff::controlled_start() {
        return Ok(StageLaunch::Disabled);
    }
    let home = storage::canonical_pending(&options.home)?;
    let Some((cache, channel)) = cache_channel(&home)? else {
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
    let home = storage::prepare_host_home(&crate::RunOptions::current()?.home)?;
    let (cache, channel) = cache_channel(&home)?.context("missing runtime cache")?;
    let selected = Selector::read(&home)?
        .channels
        .remove(&channel)
        .context("missing runtime selector")?;
    selected.validate(&channel)?;
    eligible(&home)?;
    let runtime = lease(&cache, &home, selected, false)?;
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

pub(crate) fn activate(home: &Path, managed: bool, lock: &File) -> Result<()> {
    if managed && !std::env::current_exe()?.ends_with(EXE) {
        return Ok(());
    }
    let Some((cache, channel)) = cache_channel(home)? else {
        return Ok(());
    };
    if !managed {
        eligible_with_lease(home, Some(lock))?;
    }
    let runtime = choose_eligible(&cache, home, &channel, None, false)?;
    #[cfg(test)]
    let expected_version = std::env::var("AREAL_TEST_PINNED_OLD_VERSION")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into());
    #[cfg(not(test))]
    let expected_version = env!("CARGO_PKG_VERSION");
    ensure!(
        runtime.root.join(EXE) == std::env::current_exe()?.canonicalize()?
            && runtime.candidate.version == expected_version,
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
        check_revocation(
            runtime.root.parent().context("invalid runtime")?,
            &runtime.candidate,
        )?;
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
    let resources = tests::fixture(&home.join("distribution"));
    bundle::seal(&resources, "1.2.3", &signature::test_key()).unwrap();
    let candidate = bundle::stage(
        &cache,
        &resources,
        bundle::inspect(&resources, "1.2.3").unwrap(),
    )
    .unwrap();
    lease(&cache, home, candidate.clone(), true).unwrap();
    storage::write(&home.join(SELECTOR), &Selector::default()).unwrap();
    update::publish_offer(home, "stable", candidate.clone()).unwrap();
    assert_eq!(
        update::publish_offer(home, "stable", candidate.clone()).unwrap()["bundleDigest"],
        candidate.digest
    );
    assert!(Upgrade::read_offer(home, cache.clone(), "stable".into(), "1.2.4").is_err());
    Upgrade::read_offer(home, cache, "stable".into(), "1.2.3").unwrap()
}

pub(crate) fn web_digests() -> Result<BTreeMap<String, String>> {
    bundle::web_digests(ACTIVE.get().context("missing Host runtime")?)
}

#[cfg(test)]
pub(crate) fn executable_fixture(home: &Path) -> Result<Upgrade> {
    let source = tests::fixture(&home.join("source"));
    let executable = source.join("areal-core/bin/areal");
    fs::remove_file(&executable)?;
    fs::copy(std::env::current_exe()?, &executable)?;
    let core = source.join("areal-core/manifest.json");
    let mut pins: serde_json::Value = serde_json::from_slice(&fs::read(&core)?)?;
    pins["files"]["bin/areal"] = serde_json::json!(storage::file_digest(&executable)?);
    fs::write(&core, serde_json::to_vec(&pins)?)?;
    let version = env!("CARGO_PKG_VERSION");
    let cache = home.join("runtime/stable");
    storage::private_dir(&cache)?;
    seal_host_runtime(source.parent().unwrap(), &signature::test_key())?;
    let inventory = bundle::inspect(&source, version)?;
    let candidate = bundle::stage(&cache, &source, inventory)?;
    lease(&cache, home, candidate.clone(), true)?;
    update::publish_offer(home, "stable", candidate)?;
    fs::remove_dir_all(home.join("source"))?;
    Upgrade::read_offer(home, cache, "stable".to_owned(), version)
}

#[cfg(test)]
pub(crate) fn check_cold_fixture(home: &Path, staged: &Upgrade) -> Result<()> {
    let runtime = choose_eligible(&home.join("cache"), home, staged.selection().0, None, false)?;
    ensure!(runtime.root.join(EXE) == staged.executable());
    Ok(())
}
