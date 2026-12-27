use super::*;
use rustix::fs::{CWD, RenameFlags, renameat_with};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt, symlink};

const GROUPS: [&str; 5] = [
    "areal-core",
    "browser",
    "areal-relay",
    "web",
    "host-build.json",
];
pub(super) const RES: &str = "payload";
pub(super) const EXE: &str = "payload/areal-core/bin/areal";

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Entry {
    File { sha256: String, executable: bool },
    Symlink { target: String },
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
        let meta = path.symlink_metadata()?;
        if meta.is_symlink() {
            // 浏览器签名封存了框架链接的原始文本。仅保留包内相对链接，绝不遍历别名。
            let app = resources
                .join("browser")
                .join(areal_local_service::distribution::CHROMIUM_ROOT);
            let target = fs::read_link(&path)?;
            let text = target.to_str().context("invalid link encoding")?;
            let resolved = path.canonicalize()?;
            ensure!(
                path != app
                    && path.starts_with(&app)
                    && !target.is_absolute()
                    && !text.contains('\\')
                    && !text.split('/').any(|part| part == "..")
                    && resolved != app
                    && resolved.starts_with(&app),
                "unsafe runtime link"
            );
            self.files.insert(
                name.into(),
                Entry::Symlink {
                    target: text.into(),
                },
            );
            return Ok(());
        }
        ensure!(path.canonicalize()? == path, "unsafe runtime path");
        if meta.is_dir() {
            if !source {
                storage::check_private_dir(&path)?;
            }
            for item in fs::read_dir(&path)? {
                self.scan(resources, &name.join(item?.file_name()), source)?;
            }
        } else {
            ensure!(
                meta.is_file() && meta.mode() & 0o6022 == 0 && (source || meta.nlink() == 1),
                "unsafe runtime file"
            );
            self.files.insert(
                name.into(),
                Entry::File {
                    sha256: storage::file_digest(&path)?,
                    executable: meta.mode() & 0o100 != 0,
                },
            );
        }
        Ok(())
    }
    fn validate(&self, resources: &Path) -> Result<serde_json::Value> {
        // 解析的必须是签名清单锁定的同一份字节，不能在校验后再读一次取版本。
        let path = Path::new("areal-core/manifest.json");
        let bytes = fs::read(resources.join(path))?;
        ensure!(
            matches!(self.files.get(path), Some(Entry::File { sha256, .. })
            if *sha256 == storage::digest(&bytes)),
            "Core manifest digest mismatch"
        );
        let core: serde_json::Value = serde_json::from_slice(&bytes)?;
        let files = core["files"].as_object().context("missing Core manifest")?;
        ensure!(
            core["apiVersion"] == "areal.core.v1",
            "unsupported Core API"
        );
        for (name, digest) in files {
            ensure!(
                self.files
                    .get(&PathBuf::from("areal-core").join(name))
                    .is_some_and(|e| matches!(e, Entry::File{sha256,..} if digest == sha256)),
                "Core digest mismatch"
            );
        }
        let bin = resources.join("areal-core/bin");
        let runtime = areal_local_service::runtime_bin_dir(&bin).canonicalize()?;
        for name in ["areal", "areal-runtime", "areal-runtime-fs"] {
            let path = if name == "areal" {
                bin.join(name)
            } else {
                runtime.join(name)
            };
            let relative = path.strip_prefix(resources)?;
            ensure!(
                matches!(
                    self.files.get(relative),
                    Some(Entry::File {
                        executable: true,
                        ..
                    })
                ) && files.contains_key(
                    relative
                        .strip_prefix("areal-core")?
                        .to_str()
                        .context("invalid Core path")?
                ),
                "missing runtime executable {name}"
            );
        }
        let pins: serde_json::Value =
            serde_json::from_slice(&fs::read(resources.join("browser/manifest.json"))?)?;
        for (key, path) in [
            ("runtime", "areal-browser-worker"),
            ("node", "node"),
            ("provider", "dist/modeBProvider.cjs"),
            ("worker", "dist/modeBWorker.cjs"),
            (
                "chromium",
                areal_local_service::distribution::CHROMIUM_ENTRY,
            ),
        ] {
            let pin = &pins[key];
            ensure!(
                pin["path"] == path
                    && self
                        .files
                        .get(&PathBuf::from("browser").join(path))
                        .is_some_and(|e| matches!(e, Entry::File {sha256,executable:true} if pin["sha256"] == *sha256)),
                "invalid browser pin {key}"
            );
        }
        for path in [
            "browser/versions.json",
            "browser/package.json",
            "browser/playwright-core/package.json",
            "web/index.html",
            "host-build.json",
        ] {
            ensure!(
                self.files.contains_key(Path::new(path)),
                "missing runtime asset {path}"
            );
        }
        crate::local_relay::verify_runtime(&resources.join("areal-relay"))?;
        Ok(core)
    }
}

pub(super) fn verify(root: &Path, entry: &Candidate) -> Result<()> {
    verified_core(root, entry).map(drop)
}

pub(super) fn verified_core(root: &Path, entry: &Candidate) -> Result<serde_json::Value> {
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
    authenticate(root, &bytes)?;
    let manifest: Manifest = serde_json::from_slice(&bytes)?;
    let resources = root.join(RES);
    ensure!(
        resources.canonicalize()? == resources && fs::read_dir(root)?.count() == 3,
        "invalid runtime layout"
    );
    ensure!(
        manifest == Manifest::collect(&resources, &entry.version, false)?
            && manifest.digest()? == entry.digest,
        "runtime inventory mismatch"
    );
    manifest.validate(&resources)
}

pub(super) struct Inventory {
    pub candidate: Candidate,
    manifest: Manifest,
    signature: Vec<u8>,
}
pub(super) fn seal(
    resources: &Path,
    version: &str,
    key: &ring::signature::Ed25519KeyPair,
) -> Result<String> {
    let manifest = Manifest::collect(resources, version, true)?;
    manifest.validate(resources)?;
    let bytes = serde_json::to_vec(&manifest)?;
    let sig = key.sign(&bytes);
    signature::verify_manifest(&bytes, sig.as_ref())?;
    let root = resources.parent().context("missing package root")?;
    storage::write_bytes(&root.join("manifest.json"), &bytes)?;
    storage::write_bytes(&root.join("manifest.sig"), sig.as_ref())?;
    manifest.digest()
}

pub(super) fn inspect(resources: &Path, version: &str) -> Result<Inventory> {
    ensure!(
        resources.canonicalize()? == resources,
        "invalid source resources"
    );
    let manifest = Manifest::collect(resources, version, true)?;
    let candidate = Candidate {
        version: version.into(),
        digest: manifest.digest()?,
    };
    let bytes = serde_json::to_vec(&manifest)?;
    let root = resources.parent().context("missing runtime root")?;
    ensure!(
        fs::read(root.join("manifest.json"))? == bytes,
        "source manifest changed"
    );
    let signature = authenticate(root, &bytes)?;
    Ok(Inventory {
        signature,
        candidate,
        manifest,
    })
}

pub(super) fn stage(cache: &Path, resources: &Path, inventory: Inventory) -> Result<Candidate> {
    let Inventory {
        signature,
        candidate,
        manifest,
    } = inventory;
    check_revocation(cache, &candidate)?;
    let root = cache.join(&candidate.digest);
    if !root.try_exists()? {
        let temp = tempfile::Builder::new()
            .prefix(&format!("staging.{}.", std::process::id()))
            .tempdir_in(cache)?;
        let dest = temp.path().join(RES);
        for (name, entry) in &manifest.files {
            let file = dest.join(name);
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(file.parent().unwrap())?;
            match entry {
                Entry::Symlink { target } => symlink(target, &file)?,
                Entry::File { executable, .. } => {
                    fs::copy(resources.join(name), &file)?;
                    fs::set_permissions(
                        &file,
                        fs::Permissions::from_mode(if *executable { 0o500 } else { 0o400 }),
                    )?;
                    File::open(&file)?.sync_all()?;
                }
            }
        }
        storage::write_bytes(
            &temp.path().join("manifest.json"),
            &serde_json::to_vec(&manifest)?,
        )?;
        storage::write_bytes(&temp.path().join("manifest.sig"), &signature)?;
        verify(temp.path(), &candidate)?;
        match renameat_with(CWD, temp.path(), CWD, &root, RenameFlags::NOREPLACE) {
            Ok(()) => {
                let _ = temp.keep();
                File::open(cache)?.sync_all()?;
            }
            Err(rustix::io::Errno::EXIST) => (),
            Err(e) => return Err(e.into()),
        }
    }
    verify(&root, &candidate)?;
    Ok(candidate)
}

/// 冷启动重新核对即将执行的文件，不能仅凭同一路径或初次清单就派生子进程。
pub(super) fn verify_group(root: &Path, candidate: &Candidate, group: &str) -> Result<()> {
    ensure!(
        root.canonicalize()? == root && root.join("manifest.json").symlink_metadata()?.is_file(),
        "invalid staged manifest"
    );
    let bytes = fs::read(root.join("manifest.json"))?;
    ensure!(
        storage::digest(&bytes) == candidate.digest,
        "staged manifest changed"
    );
    authenticate(root, &bytes)?;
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

fn authenticate(root: &Path, bytes: &[u8]) -> Result<Vec<u8>> {
    let path = root.join("manifest.sig");
    let m = path.symlink_metadata()?;
    ensure!(
        m.is_file() && m.len() == 64,
        "invalid Host runtime signature"
    );
    let sig = fs::read(path)?;
    signature::verify_manifest(bytes, &sig)?;
    Ok(sig)
}
pub(super) fn web_digests(runtime: &Runtime) -> Result<BTreeMap<String, String>> {
    let bytes = fs::read(runtime.root.join("manifest.json"))?;
    ensure!(storage::digest(&bytes) == runtime.candidate.digest);
    authenticate(&runtime.root, &bytes)?;
    let manifest: Manifest = serde_json::from_slice(&bytes)?;
    manifest
        .files
        .into_iter()
        .filter(|(name, _)| name.starts_with("web"))
        .map(|(name, entry)| {
            let Entry::File { sha256, .. } = entry else {
                anyhow::bail!("invalid web resource")
            };
            Ok((
                name.to_str().context("invalid web path")?.to_owned(),
                sha256,
            ))
        })
        .collect()
}
