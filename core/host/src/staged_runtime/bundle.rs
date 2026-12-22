use super::*;
use rustix::fs::{CWD, RenameFlags, renameat_with};
use std::os::unix::fs::{MetadataExt, PermissionsExt};

const GROUPS: [&str; 5] = [
    "areal-core",
    "areal-browser",
    "areal-relay",
    "areal-gui",
    "desktop-build.json",
];
pub(super) const RES: &str = "Contents/Resources";
pub(super) const EXE: &str = "Contents/Resources/areal-core/bin/areal";

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Entry {
    sha256: String,
    executable: bool,
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Manifest {
    protocol: u32,
    platform: String,
    version: String,
    files: BTreeMap<PathBuf, Entry>,
}
impl Manifest {
    fn digest(&self) -> Result<String> {
        Ok(storage::digest(&serde_json::to_vec(self)?))
    }
    fn collect(resources: &Path, version: &str, source: bool) -> Result<Self> {
        let mut manifest = Self {
            protocol: crate::VERSION,
            platform: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
            version: version.into(),
            files: BTreeMap::new(),
        };
        if !source {
            for item in fs::read_dir(resources)? {
                let item = item?;
                ensure!(
                    GROUPS.iter().any(|&name| item.file_name() == name),
                    "unexpected runtime asset"
                );
            }
        }
        for group in GROUPS {
            manifest.scan(resources, Path::new(group), source)?;
        }
        Ok(manifest)
    }
    fn scan(&mut self, resources: &Path, name: &Path, source: bool) -> Result<()> {
        let path = resources.join(name);
        let real = path.canonicalize()?;
        // Chromium 的版本化框架有内部别名。只展开框架内部目标，拒绝环路、外链和缓存中的所有链接。
        if real != path {
            let app = resources.join("areal-browser/Browser.app");
            ensure!(
                source
                    && path.starts_with(&app)
                    && real.starts_with(&app)
                    && name.components().count() < 64,
                "unsafe runtime link"
            );
        }
        let meta = real.symlink_metadata()?;
        if meta.is_dir() {
            for item in fs::read_dir(&real)? {
                self.scan(resources, &name.join(item?.file_name()), source)?;
            }
        } else {
            ensure!(
                meta.is_file() && meta.mode() & 0o6022 == 0 && (source || meta.nlink() == 1),
                "unsafe runtime file"
            );
            self.files.insert(
                name.into(),
                Entry {
                    sha256: storage::file_digest(&real)?,
                    executable: meta.mode() & 0o100 != 0,
                },
            );
        }
        Ok(())
    }
    fn validate(&self, resources: &Path) -> Result<()> {
        let core: serde_json::Value =
            serde_json::from_slice(&fs::read(resources.join("areal-core/manifest.json"))?)?;
        let files = core["files"].as_object().context("missing Core manifest")?;
        ensure!(
            core["apiVersion"] == "areal.core.v1",
            "unsupported Core API"
        );
        for (name, digest) in files {
            ensure!(
                self.files
                    .get(&PathBuf::from("areal-core").join(name))
                    .is_some_and(|e| *digest == e.sha256),
                "Core digest mismatch"
            );
        }
        let bin = resources.join("areal-core/bin");
        let runtime = areal_local_service::runtime_bin_dir(&bin).canonicalize()?;
        for name in ["areal", "areal-runtime", "areal-runtime-fs"]
            .into_iter()
            .chain(cfg!(target_os = "linux").then_some("areal-runtime-reaper"))
        {
            let path = if name == "areal" {
                bin.join(name)
            } else {
                runtime.join(name)
            };
            let relative = path.strip_prefix(resources)?;
            ensure!(
                self.files.get(relative).is_some_and(|v| v.executable)
                    && files.contains_key(
                        relative
                            .strip_prefix("areal-core")?
                            .to_str()
                            .context("invalid Core path")?
                    ),
                "missing runtime executable {name}"
            );
        }
        let pins: serde_json::Value =
            serde_json::from_slice(&fs::read(resources.join("areal-browser/manifest.json"))?)?;
        for (key, path) in [
            ("runtime", "areal-browser-worker"),
            ("node", "node"),
            ("provider", "dist/modeBProvider.cjs"),
            ("worker", "dist/modeBWorker.cjs"),
            (
                "chromium",
                "Browser.app/Contents/MacOS/Google Chrome for Testing",
            ),
        ] {
            let pin = &pins[key];
            ensure!(
                pin["path"] == path
                    && self
                        .files
                        .get(&PathBuf::from("areal-browser").join(path))
                        .is_some_and(|e| e.executable && pin["sha256"] == e.sha256),
                "invalid browser pin {key}"
            );
        }
        for path in [
            "areal-browser/versions.json",
            "areal-browser/package.json",
            "areal-browser/playwright-core/package.json",
            "areal-gui/index.html",
            "desktop-build.json",
        ] {
            ensure!(
                self.files.contains_key(Path::new(path)),
                "missing runtime asset {path}"
            );
        }
        crate::local_relay::verify_runtime(&resources.join("areal-relay"))?;
        crate::gateway::direct::Assets::load(&resources.join("areal-gui"))?;
        Ok(())
    }
}

pub(super) fn verify(root: &Path, entry: &Candidate) -> Result<()> {
    ensure!(root.canonicalize()? == root, "invalid runtime root");
    let manifest_path = root.join("manifest.json");
    ensure!(
        manifest_path.symlink_metadata()?.is_file(),
        "invalid manifest"
    );
    let bytes = fs::read(manifest_path)?;
    ensure!(
        storage::digest(&bytes) == entry.digest,
        "runtime manifest mismatch"
    );
    let manifest: Manifest = serde_json::from_slice(&bytes)?;
    let resources = root.join(RES);
    ensure!(
        resources.canonicalize()? == resources
            && fs::read_dir(root)?.count() == 2
            && fs::read_dir(root.join("Contents"))?.count() == 1,
        "invalid runtime layout"
    );
    ensure!(
        manifest == Manifest::collect(&resources, &entry.version, false)?,
        "runtime inventory mismatch"
    );
    manifest.validate(&resources)
}

pub(super) fn stage(
    cache: &Path,
    resources: &Path,
    version: &str,
    authenticate: impl FnOnce(&Candidate) -> Result<()>,
) -> Result<Candidate> {
    ensure!(
        resources.canonicalize()? == resources,
        "invalid source resources"
    );
    let manifest = Manifest::collect(resources, version, true)?;
    let candidate = Candidate {
        version: version.into(),
        digest: manifest.digest()?,
    };
    authenticate(&candidate)?;
    let root = cache.join(&candidate.digest);
    if !root.try_exists()? {
        let temp = tempfile::Builder::new()
            .prefix(&format!("staging.{}.", std::process::id()))
            .tempdir_in(cache)?;
        let dest = temp.path().join(RES);
        for (name, entry) in &manifest.files {
            let file = dest.join(name);
            fs::create_dir_all(file.parent().unwrap())?;
            fs::copy(resources.join(name), &file)?;
            fs::set_permissions(
                &file,
                fs::Permissions::from_mode(if entry.executable { 0o500 } else { 0o400 }),
            )?;
            File::open(&file)?.sync_all()?;
        }
        storage::write_bytes(
            &temp.path().join("manifest.json"),
            &serde_json::to_vec(&manifest)?,
        )?;
        verify(temp.path(), &candidate)?;
        match renameat_with(CWD, temp.path(), CWD, &root, RenameFlags::NOREPLACE) {
            Ok(()) => File::open(cache)?.sync_all()?,
            Err(rustix::io::Errno::EXIST) => (),
            Err(e) => return Err(e.into()),
        }
    }
    verify(&root, &candidate)?;
    Ok(candidate)
}

/// 冷启动重新核对即将执行的文件，不能仅凭同一路径或初次清单就派生子进程。
pub(super) fn verify_group(root: &Path, candidate: &Candidate, group: &str) -> Result<()> {
    let bytes = fs::read(root.join("manifest.json"))?;
    ensure!(
        storage::digest(&bytes) == candidate.digest,
        "staged manifest changed"
    );
    let mut expected: Manifest = serde_json::from_slice(&bytes)?;
    expected.files.retain(|path, _| path.starts_with(group));
    let mut found = Manifest {
        protocol: crate::VERSION,
        version: candidate.version.clone(),
        platform: expected.platform.clone(),
        files: BTreeMap::new(),
    };
    found.scan(&root.join(RES), Path::new(group), false)?;
    ensure!(
        !expected.files.is_empty() && expected == found,
        "staged runtime changed"
    );
    Ok(())
}
