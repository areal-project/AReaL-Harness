//! 在线只发布不可变候选，不修改选择器。切换权仍在 host.update 持有的原停止操作。
use super::*;
use serde_json::{Value, json};

fn offer(home: &Path, channel: &str, version: &str) -> PathBuf {
    home.join(format!("runtime-offer-{channel}-{version}.json"))
}

pub async fn stage_update(home: &Path) -> Result<Value> {
    storage::check_private_dir(home)?;
    let (cache, channel) = cache_channel(home)?.context("missing runtime cache")?;
    let exe = std::env::current_exe()?.canonicalize()?;
    ensure!(
        exe.ends_with(EXE) && !exe.starts_with(&cache),
        "expected standalone Host package"
    );
    let version = env!("CARGO_PKG_VERSION");
    channel_version(&channel, version)?;
    let resources = exe.ancestors().nth(3).context("missing resources")?;
    ensure!(!cache.starts_with(resources), "nested runtime cache");
    let team = resolve_verify_team(&exe).await?;
    let inventory = bundle::inspect(resources, version)?;
    if let Some(pin) = std::env::var_os("AREAL_STAGED_RUNTIME_SHA256") {
        ensure!(
            pin == inventory.candidate.digest.as_str(),
            "untrusted runtime digest"
        );
    }
    if let Some(team) = &team {
        signature::source(resources, team).await?;
    }
    let runtime = lease(&cache, home, inventory.candidate.clone(), true)?;
    let candidate = bundle::stage(&cache, resources, inventory)?;
    if let Some(team) = &team {
        signature::staged(&runtime.root, team).await?;
    }
    bundle::verify(&runtime.root, &candidate)?;
    publish_offer(home, &channel, candidate)
}

async fn resolve_verify_team(exe: &Path) -> Result<Option<String>> {
    #[cfg(test)]
    if ALLOW_TEST_ADHOC_CODESIGN.with(std::cell::Cell::get) {
        return Ok(None);
    }
    signature::team(exe).await.map(Some)
}

pub(super) fn publish_offer(home: &Path, channel: &str, candidate: Candidate) -> Result<Value> {
    let version = &candidate.version;
    let path = offer(home, channel, version);
    let mut tmp = tempfile::NamedTempFile::new_in(home)?;
    serde_json::to_writer(&mut tmp, &candidate)?;
    tmp.as_file().sync_all()?;
    if let Err(e) = tmp.persist_noclobber(&path) {
        ensure!(
            e.error.kind() == std::io::ErrorKind::AlreadyExists
                && storage::read::<Candidate>(&path)? == candidate,
            "conflicting runtime offer"
        );
    }
    File::open(home)?.sync_all()?;
    Ok(json!({"version":version,"bundleDigest":candidate.digest}))
}

pub async fn verify_runtime(home: &Path) -> Result<Value> {
    storage::check_private_dir(home)?;
    let (cache, channel) = cache_channel(home)?.context("missing runtime cache")?;
    let runtime = choose(&cache, home, &channel, None, false)?;
    if let Some(team) = resolve_verify_team(&std::env::current_exe()?).await? {
        signature::staged(&runtime.root, &team).await?;
    }
    Ok(
        json!({"version":runtime.candidate.version,"bundleDigest":runtime.candidate.digest,"executable":runtime.root.join(EXE)}),
    )
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Upgrade {
    cache: PathBuf,
    channel: String,
    candidate: Candidate,
}

impl Upgrade {
    pub(crate) async fn load(home: &Path, version: &str) -> Result<Self> {
        let active = ACTIVE.get().context("no staged runtime")?;
        let cache = active
            .root
            .parent()
            .context("invalid staged path")?
            .to_owned();
        let channel = runtime_channel();
        let upgrade = Self::read_offer(home, cache, channel, version)?;
        let runtime = lease(&upgrade.cache, home, upgrade.candidate.clone(), false)?;
        if let Some(team) = resolve_verify_team(&std::env::current_exe()?).await? {
            signature::staged(&runtime.root, &team).await?;
        }
        Ok(upgrade)
    }

    /// Stages (if invoked directly from an un-staged standalone `payload/areal-core/bin/areal`
    /// distribution) and strictly verifies the candidate bundle *before* stopping an un-staged
    /// older running Host (`C2` Branch 2).
    pub(crate) async fn prepare_first_transition(
        home: &Path,
        target_version: &str,
        target_digest: &str,
    ) -> Result<Self> {
        storage::check_private_dir(home)?;
        eligible(home)?;
        let (cache, channel) = cache_channel_for_version(home, target_version)?;
        if !offer(home, &channel, target_version).try_exists()? {
            let exe = std::env::current_exe()?.canonicalize()?;
            if exe.ends_with(EXE)
                && !exe.starts_with(&cache)
                && env!("CARGO_PKG_VERSION") == target_version
            {
                let staged = stage_update(home).await?;
                ensure!(
                    staged["version"] == target_version && staged["bundleDigest"] == target_digest,
                    "staged offer does not match requested target"
                );
            }
        }
        let upgrade = Self::read_offer(home, cache, channel.clone(), target_version)?;
        ensure!(
            upgrade.candidate.digest == target_digest,
            "staged runtime offer digest mismatch"
        );
        let selector = Selector::read(home)?;
        ensure!(
            decide(
                selector.channels.get(&channel),
                Some(&upgrade.candidate),
                &channel
            )? == upgrade.candidate,
            "runtime rollback"
        );
        let runtime = lease(&upgrade.cache, home, upgrade.candidate.clone(), true)?;
        if let Some(team) = resolve_verify_team(&std::env::current_exe()?).await? {
            signature::staged(&runtime.root, &team).await?;
        }
        let core_manifest = upgrade.verified_core(&upgrade.executable(), target_version)?;
        let state_ver = core_manifest["stateVersion"]
            .as_u64()
            .filter(|v| (1..=u64::from(u32::MAX)).contains(v))
            .context("missing or invalid target stateVersion")?;
        ensure!(
            state_ver >= u64::from(areal_engine::state_version()),
            "target stateVersion is older than current reader"
        );
        Ok(upgrade)
    }

    /// Commits the verified candidate into `runtime-selector.json` under an exclusive `host.lock`
    /// right after the older un-staged Host cleanly stops and before spawning from `payload/areal-core/bin/areal` (`C2`).
    pub(crate) fn commit_first_transition(&self, home: &Path, lock: &File) -> Result<PathBuf> {
        storage::check_lock_identity(lock, &home.join("host.lock"))?;
        eligible_with_lease(home, Some(lock))?;
        let exe = self.executable();
        self.verify(&exe, &self.candidate.version)?;
        let runtime = choose_eligible(
            &self.cache,
            home,
            &self.channel,
            Some(&self.candidate),
            true,
        )?;
        ensure!(
            runtime.candidate == self.candidate && runtime.root.join(EXE) == exe,
            "staged runtime selection mismatch"
        );
        Ok(exe)
    }
    pub(super) fn read_offer(
        home: &Path,
        cache: PathBuf,
        channel: String,
        version: &str,
    ) -> Result<Self> {
        channel_version(&channel, version)?;
        let candidate: Candidate = storage::read(&offer(home, &channel, version))?;
        candidate.validate(&channel)?;
        ensure!(candidate.version == version, "wrong offer version");
        Ok(Self {
            cache,
            channel,
            candidate,
        })
    }
    pub(crate) fn executable(&self) -> PathBuf {
        self.cache.join(&self.candidate.digest).join(EXE)
    }
    pub(crate) fn verify(&self, exe: &Path, version: &str) -> Result<()> {
        self.verified_core(exe, version).map(drop)
    }
    pub(crate) fn verified_core(&self, exe: &Path, version: &str) -> Result<Value> {
        self.candidate.validate(&self.channel)?;
        storage::check_private_dir(&self.cache)?;
        ensure!(
            self.cache.canonicalize()? == self.cache && exe.canonicalize()? == exe,
            "staged path changed"
        );
        ensure!(
            version == self.candidate.version && exe == self.executable(),
            "staged target changed"
        );
        check_revocation(&self.cache, &self.candidate)?;
        bundle::verified_core(&self.cache.join(&self.candidate.digest), &self.candidate)
    }
    pub(crate) fn selection(&self) -> (&str, &str) {
        (&self.channel, &self.candidate.digest)
    }
    pub(crate) fn activate(&self, home: &Path) -> Result<()> {
        self.verify(
            &std::env::current_exe()?.canonicalize()?,
            env!("CARGO_PKG_VERSION"),
        )?;
        let runtime = lease(&self.cache, home, self.candidate.clone(), false)?;
        ensure!(ACTIVE.set(runtime).is_ok(), "already active");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn staged_upgrade_binds_version_executable_inventory_and_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let resources = super::super::tests::fixture(&base.join("distribution"));
        bundle::seal(&resources, "1.2.3", &signature::test_key()).unwrap();
        let cache = base.join("cache");
        storage::private_dir(&cache).unwrap();
        let candidate = bundle::stage(
            &cache,
            &resources,
            bundle::inspect(&resources, "1.2.3").unwrap(),
        )
        .unwrap();
        let upgrade = Upgrade {
            cache,
            channel: "stable".to_string(),
            candidate,
        };
        let exe = upgrade.executable();
        upgrade.verify(&exe, "1.2.3").unwrap();
        let core = exe.ancestors().nth(2).unwrap().join("manifest.json");
        let original = base.join("original.json");
        let mut forged = upgrade.verified_core(&exe, "1.2.3").unwrap();
        assert_eq!(forged["stateVersion"], areal_engine::state_version());
        forged["stateVersion"] = json!(99);
        forged["coreBuild"]["stateVersion"] = json!(99);
        fs::rename(&core, &original).unwrap();
        storage::write(&core, &forged).unwrap();
        fs::set_permissions(&core, fs::metadata(&original).unwrap().permissions()).unwrap();
        assert!(upgrade.verified_core(&exe, "1.2.3").is_err());
        fs::rename(original, core).unwrap();
        upgrade.verify(&exe, "1.2.3").unwrap();
        assert!(upgrade.verify(&exe, "1.2.4").is_err());
        assert!(
            upgrade
                .verify(&resources.join("bin/areal"), "1.2.3")
                .is_err()
        );
        let revoked = upgrade
            .cache
            .join("revoked")
            .join(&upgrade.candidate.digest);
        storage::private_dir(revoked.parent().unwrap()).unwrap();
        fs::write(&revoked, b"").unwrap();
        assert!(upgrade.verify(&exe, "1.2.3").is_err());
        fs::remove_file(&revoked).unwrap();
        fs::write(exe.parent().unwrap().join("foreign"), b"replacement").unwrap();
        assert!(upgrade.verify(&exe, "1.2.3").is_err());
    }

    #[tokio::test]
    async fn stage_and_verify_refuse_public_home_before_cache_lookup() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).unwrap();
        for result in [
            stage_update(root.path()).await,
            verify_runtime(root.path()).await,
        ] {
            assert!(result.unwrap_err().to_string().contains("mode 700"));
        }
    }
}
