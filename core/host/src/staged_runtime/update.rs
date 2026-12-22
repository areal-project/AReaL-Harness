//! 在线只发布不可变候选，不修改选择器。切换权仍在 host.update 持有的原停止操作。
use super::*;
use serde_json::{Value, json};

fn offer(home: &Path, channel: &str, version: &str) -> PathBuf {
    home.join(format!("runtime-offer-{channel}-{version}.json"))
}

pub async fn stage_update(home: &Path) -> Result<Value> {
    let (cache, channel) = cache_channel()?.context("missing runtime cache")?;
    let exe = std::env::current_exe()?.canonicalize()?;
    ensure!(
        exe.ends_with(EXE) && !exe.starts_with(&cache),
        "expected installed desktop"
    );
    let version = env!("CARGO_PKG_VERSION");
    channel_version(&channel, version)?;
    let resources = exe.ancestors().nth(3).context("missing resources")?;
    ensure!(!cache.starts_with(resources), "nested runtime cache");
    let team = signature::team(&exe).await?;
    let inventory = bundle::inspect(resources, version)?;
    if let Some(pin) = std::env::var_os("AREAL_STAGED_RUNTIME_SHA256") {
        ensure!(
            pin == inventory.candidate.digest.as_str(),
            "untrusted runtime digest"
        );
    }
    signature::source(resources, &team).await?;
    let runtime = lease(&cache, home, inventory.candidate.clone(), true)?;
    let candidate = bundle::stage(&cache, resources, inventory)?;
    signature::staged(&runtime.root, &team).await?;
    bundle::verify(&runtime.root, &candidate)?;
    let path = offer(home, &channel, version);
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
    let (cache, channel) = cache_channel()?.context("missing runtime cache")?;
    let runtime = choose(&cache, home, &channel, None, false)?;
    let team = signature::team(&std::env::current_exe()?).await?;
    signature::staged(&runtime.root, &team).await?;
    Ok(json!({"version":runtime.candidate.version,"bundleDigest":runtime.candidate.digest}))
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
        let channel = std::env::var(CHANNEL)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "stable".into());
        channel_version(&channel, version)?;
        let candidate: Candidate = storage::read(&offer(home, &channel, version))?;
        candidate.validate(&channel)?;
        ensure!(candidate.version == version, "wrong offer version");
        let runtime = lease(&cache, home, candidate.clone(), false)?;
        let team = signature::team(&std::env::current_exe()?).await?;
        signature::staged(&runtime.root, &team).await?;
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
        bundle::verify(&self.cache.join(&self.candidate.digest), &self.candidate)
    }
    pub(crate) fn activate(self, home: &Path) -> Result<()> {
        self.verify(
            &std::env::current_exe()?.canonicalize()?,
            env!("CARGO_PKG_VERSION"),
        )?;
        let runtime = lease(&self.cache, home, self.candidate.clone(), false)?;
        let path = home.join(SELECTOR);
        let mut entries = storage::read::<Selector>(&path)?;
        ensure!(
            decide(
                entries.get(&self.channel),
                Some(&self.candidate),
                &self.channel
            )? == self.candidate,
            "staged rollback"
        );
        entries.insert(self.channel, self.candidate);
        storage::write(&path, &entries)?;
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
        let resources = super::super::tests::fixture(&base.join("Desktop.app"));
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
}
