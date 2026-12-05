//! 发行包快照。发布的目录只有读取和整目录回收两种操作。
use super::*;
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::DirBuilderExt, path::Component, process::Command};

const APP: &str = "AReaL Harness GUI.app";
const BIN: &str = "Contents/Resources/areal-core/bin/areal";
const LAUNCHER: &str = "Contents/MacOS/AReaL Harness GUI";
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Snapshot {
    pub id: String,
    pub backend: String,
    pub digest: String,
    pub sequence: u64,
    pub version: String,
}
fn root(home: &Path) -> PathBuf {
    home.join("runtime/bundles")
}
pub(super) fn valid(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub(crate) fn app_of(exe: &Path) -> Option<&Path> {
    exe.ancestors()
        .nth(5)
        .filter(|p| p.extension().is_some_and(|s| s == "app") && p.join(BIN) == exe)
}
impl Snapshot {
    pub fn app(&self, home: &Path) -> PathBuf {
        root(home).join(&self.id).join(APP)
    }
    pub fn exe(&self, home: &Path) -> PathBuf {
        self.app(home).join(BIN)
    }
    pub fn read(home: &Path, id: &str) -> Result<Self> {
        ensure!(valid(id), "invalid snapshot ID");
        let dir = root(home).join(id);
        ensure!(dir.canonicalize()? == dir, "snapshot directory changed");
        let snapshot: Self = storage::read(&dir.join("snapshot.json"))?;
        ensure!(
            snapshot.id == id && valid(&snapshot.backend) && valid(&snapshot.digest),
            "invalid snapshot record"
        );
        Ok(snapshot)
    }
    pub fn current(home: &Path, exe: &Path) -> Result<Option<Self>> {
        let Some(path) = exe.strip_prefix(root(home)).ok() else {
            return Ok(None);
        };
        let id = path
            .iter()
            .next()
            .and_then(|s| s.to_str())
            .context("missing snapshot ID")?;
        let snapshot = Self::read(home, id)?;
        ensure!(snapshot.exe(home) == exe, "invalid snapshot executable");
        Ok(Some(snapshot))
    }
    pub fn verify(&self, home: &Path) -> Result<()> {
        ensure!(
            Self::read(home, &self.id)? == *self,
            "snapshot registration mismatch"
        );
        let app = self.app(home);
        ensure!(
            app.canonicalize()? == app && self.exe(home).canonicalize()? == self.exe(home),
            "snapshot path changed"
        );
        let observed = inspect(&app, self.sequence)?;
        ensure!(&observed == self, "snapshot contents changed");
        Ok(())
    }
}
fn identity(app: &Path) -> Result<String> {
    // 外层 Mach-O 签名绑定 CodeDirectory、Info.plist 和递归代码/资源封印。
    storage::file_digest(&app.join(LAUNCHER))
}
fn manifest(root: &Path, path: &str) -> Result<Value> {
    use std::io::Read;
    let mut bytes = Vec::new();
    fs::File::open(root.join(path))?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024 * 1024, "bundle manifest too large");
    Ok(serde_json::from_slice(&bytes)?)
}
fn declared(root: &Path, name: &str, expected: &Value) -> Result<()> {
    ensure!(
        !name.is_empty()
            && Path::new(name)
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
        "invalid bundle member"
    );
    let file = root.join(name);
    ensure!(
        file.canonicalize()? == file
            && fs::symlink_metadata(&file)?.is_file()
            && storage::file_digest(&file)? == *expected,
        "bundle manifest mismatch: {name}"
    );
    Ok(())
}
fn tree(hash: &mut Sha256, root: &Path, directory: &Path) -> Result<()> {
    let mut files = fs::read_dir(directory)?.collect::<std::io::Result<Vec<_>>>()?;
    files.sort_by_key(|e| e.file_name());
    for entry in files {
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            tree(hash, root, &path)?;
        } else {
            ensure!(entry.file_type()?.is_file(), "invalid web resource");
            hash.update(path.strip_prefix(root)?.as_os_str().as_encoded_bytes());
            hash.update([0]);
            hash.update(storage::file_digest(&path)?);
        }
    }
    Ok(())
}
fn inspect(app: &Path, sequence: u64) -> Result<Snapshot> {
    ensure!(
        cfg!(target_os = "macos"),
        "signed app snapshots require macOS"
    );
    let mut requirement = String::from("=identifier \"org.areal.harness.gui\"");
    // 正式包以运行方的签名团队约束后继；本地 ad-hoc 构建没有团队身份。
    let own = Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=4"])
        .arg(std::env::current_exe()?)
        .output()?;
    ensure!(
        own.status.success(),
        "running executable signature unavailable"
    );
    let detail = std::str::from_utf8(&own.stderr)?;
    let team = detail
        .lines()
        .find_map(|l| l.strip_prefix("TeamIdentifier="))
        .context("running signer identity unavailable")?;
    if team != "not set" {
        ensure!(
            team.bytes().all(|b| b.is_ascii_alphanumeric()) && !team.is_empty(),
            "invalid signing team"
        );
        requirement.push_str(&format!(
            " and anchor apple generic and certificate leaf[subject.OU] = \"{team}\""
        ));
    }
    ensure!(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", "-R", &requirement])
            .arg(app)
            .output()?
            .status
            .success(),
        "application signature verification failed"
    );
    let resources = app.join("Contents/Resources");
    let core = resources.join("areal-core");
    let inventory = manifest(&core, "manifest.json")?;
    let files = inventory["files"]
        .as_object()
        .context("missing Core file inventory")?;
    for required in [
        "bin/areal",
        "libexec/areal/areal-runtime",
        "libexec/areal/areal-runtime-fs",
        "libexec/areal/shells/bash",
        "libexec/areal/shells/sh",
    ] {
        ensure!(files.contains_key(required), "missing {required}");
    }
    for (name, digest) in files {
        declared(&core, name, digest)?;
    }
    let relay = resources.join("areal-relay");
    crate::local_relay::verify_packaged_relay(&relay)?;
    let gui = resources.join("areal-gui");
    let assets = manifest(&gui, "remote-assets.json")?;
    for asset in assets["assets"]
        .as_array()
        .context("missing web assets")?
        .iter()
        .chain([&assets["worker"]])
    {
        declared(&gui, text(asset, "path")?, &asset["sha256"])?;
    }
    let desktop = manifest(&resources, "desktop-build.json")?;
    ensure!(
        desktop["version"] == 1 && valid(text(&desktop, "identity")?),
        "invalid desktop build manifest"
    );
    declared(&resources, "app.asar", &desktop["files"]["app.asar"])?;
    let mut hash = Sha256::new();
    hash.update(storage::file_digest(&core.join("manifest.json"))?);
    hash.update(storage::file_digest(&relay.join("bundle.json"))?);
    let framework = app.join("Contents/Frameworks/Electron Framework.framework/Versions/Current");
    hash.update(storage::file_digest(&framework.join("Electron Framework"))?);
    hash.update(storage::file_digest(
        &framework.join("_CodeSignature/CodeResources"),
    )?);
    tree(&mut hash, &gui, &gui)?;
    Ok(Snapshot {
        version: text(&inventory, "productVersion")?
            .strip_prefix("areal ")
            .context("invalid snapshot version")?
            .into(),
        id: identity(app)?,
        backend: format!("{:x}", hash.finalize()),
        digest: text(&inventory["files"], "bin/areal")?.into(),
        sequence,
    })
}
fn latest(home: &Path) -> PathBuf {
    root(home).join("latest.json")
}
pub(super) fn latest_snapshot(home: &Path) -> Result<Option<Snapshot>> {
    storage::read_optional(&latest(home))
}
pub(crate) fn service_entry(home: &Path, exe: &Path) -> Result<PathBuf> {
    let snapshot = match Snapshot::current(home, exe)? {
        Some(s) => {
            s.verify(home)?;
            s
        }
        None => publish(home, exe)?,
    };
    Ok(snapshot.exe(home))
}
fn copy_app(source: &Path, app: &Path) -> Result<()> {
    if !Command::new("/bin/cp")
        .arg("-cRp")
        .arg(source)
        .arg(app)
        .output()?
        .status
        .success()
    {
        if app.try_exists()? {
            fs::remove_dir_all(app)?;
        }
        ensure!(
            Command::new("/usr/bin/ditto")
                .args(["--rsrc", "--extattr", "--acl", "--qtn"])
                .arg(source)
                .arg(app)
                .output()?
                .status
                .success(),
            "snapshot copy failed"
        );
    }
    Ok(())
}
pub(super) fn publish(home: &Path, exe: &Path) -> Result<Snapshot> {
    publish_with(home, exe, copy_app)
}
fn publish_with(
    home: &Path,
    exe: &Path,
    copy: impl FnOnce(&Path, &Path) -> Result<()>,
) -> Result<Snapshot> {
    let source = app_of(exe).context("not a packaged desktop executable")?;
    for dir in [home.join("runtime"), root(home)] {
        storage::private_dir(&dir)?;
    }
    let id = identity(source)?;
    let dest = root(home).join(&id);
    if dest.try_exists()? {
        let snapshot = Snapshot::read(home, &id)?;
        snapshot.verify(home)?;
        let _guard = lock(home)?;
        ensure!(
            identity(source)? == id,
            "installed app changed during publication"
        );
        if latest_snapshot(home)?.is_none_or(|latest| latest.sequence < snapshot.sequence) {
            storage::write(&latest(home), &snapshot)?;
        }
        return Ok(snapshot);
    }
    let temp = root(home).join(format!(".stage-{}", Uuid::new_v4()));
    fs::DirBuilder::new().mode(0o700).create(&temp)?;
    let result = (|| {
        let app = temp.join(APP);
        copy(source, &app)?;
        let mut snapshot = inspect(&app, 0)?;
        let _guard = lock(home)?;
        ensure!(
            snapshot.id == id && identity(source)? == id,
            "installed app changed during publication"
        );
        if dest.try_exists()? {
            return Snapshot::read(home, &id);
        }
        snapshot.sequence = latest_snapshot(home)?
            .map_or(0, |s| s.sequence)
            .checked_add(1)
            .context("snapshot sequence overflow")?;
        storage::write(&temp.join("snapshot.json"), &snapshot)?;
        fs::rename(&temp, &dest)?;
        storage::write(&latest(home), &snapshot)?;
        Ok(snapshot)
    })();
    if temp.exists() {
        let _ = fs::remove_dir_all(temp);
    }
    result
}

/// 在短交接锁内移出无引用旧目录，删除交给后台。
pub(super) fn collect(home: &Path) -> Result<()> {
    let _guard = lock(home)?;
    let l = load(home)?;
    let Some(current) = &l.current else {
        return Ok(());
    };
    let latest = latest_snapshot(home)?.context("missing publication reference")?;
    let service = crate::ServiceInstallation::snapshot_entry(home)?;
    for item in fs::read_dir(root(home))? {
        let item = item?;
        let name = item.file_name();
        let Some(id) = name.to_str().filter(|s| valid(s)) else {
            continue;
        };
        let s = Snapshot::read(home, id)?;
        if s.sequence >= current.sequence
            || id == latest.id
            || l.active
                .as_ref()
                .and_then(|a| a.snapshot.as_ref())
                .is_some_and(|a| a.id == id)
            || service.as_ref().is_some_and(|p| p.starts_with(item.path()))
        {
            continue;
        }
        let retired = root(home).join(format!(".retired-{}", Uuid::new_v4()));
        fs::rename(item.path(), &retired)?;
        // 删除大目录不占用交接锁；已摘除的名称不再可由任何入口取得。
        tokio::task::spawn_blocking(move || fs::remove_dir_all(retired));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_copy_or_missing_source_preserves_published_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap();
        let source = home.join("incoming.app");
        fs::create_dir_all(source.join("Contents/MacOS")).unwrap();
        fs::write(source.join(LAUNCHER), b"incoming").unwrap();
        let old = super::super::tests::publish_record(&home, 'a', 1);
        fs::create_dir_all(old.exe(&home).parent().unwrap()).unwrap();
        fs::write(old.exe(&home), b"old Host").unwrap();
        let failure = publish_with(&home, &source.join(BIN), |_, staged| {
            fs::create_dir(staged)?;
            fs::write(staged.join("partial"), b"incomplete")?;
            Err(std::io::Error::from_raw_os_error(libc::ENOSPC).into())
        })
        .unwrap_err();
        assert_eq!(
            failure
                .downcast_ref::<std::io::Error>()
                .unwrap()
                .raw_os_error(),
            Some(libc::ENOSPC)
        );
        fs::remove_dir_all(&source).unwrap();
        assert!(publish(&home, &source.join(BIN)).is_err());
        assert_eq!(fs::read(old.exe(&home)).unwrap(), b"old Host");
        assert_eq!(latest_snapshot(&home).unwrap(), Some(old));
        assert_eq!(fs::read_dir(super::root(&home)).unwrap().count(), 2);
    }
}
