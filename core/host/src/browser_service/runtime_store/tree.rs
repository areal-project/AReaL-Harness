use super::super::VerifiedBinaries;
use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(in super::super) fn regular(path: &Path, limit: u64) -> Result<File> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = file.metadata()?;
    let named = path.symlink_metadata()?;
    ensure!(
        m.is_file()
            && m.len() <= limit
            && m.nlink() == 1
            && (named.dev(), named.ino()) == (m.dev(), m.ino()),
        "blocked"
    );
    Ok(file)
}
pub(in super::super) fn hash(mut f: File, limit: u64) -> Result<String> {
    let mut hasher = Sha256::new();
    ensure!(
        std::io::copy(&mut (&mut f).take(limit + 1), &mut hasher)? <= limit,
        "blocked"
    );
    Ok(format!("{:x}", hasher.finalize()))
}
pub(in super::super) fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    regular(path, limit as u64)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "blocked");
    Ok(bytes)
}

pub(super) fn run(cmd: &mut Command) -> Result<()> {
    ensure!(
        cmd.env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?
            .success(),
        "blocked"
    );
    Ok(())
}

pub(super) fn verify_requirement(path: &Path, requirement: &str) -> Result<()> {
    // codesign 将不带等号的要求解释为文件路径。描述符只保存原始表达式。
    run(Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "-R"])
        .arg(format!("={requirement}"))
        .arg(path))
}

pub(super) fn verify(
    app: &Path,
    d: &Descriptor,
    fixture: bool,
    mounted: bool,
) -> Result<VerifiedBinaries> {
    let mut verified = VerifiedBinaries::default();
    let pins: BTreeSet<_> = d
        .pins
        .values()
        .map(|pin| app.join(BASE).join(&pin.path))
        .collect();
    let mut expected = BTreeMap::new();
    let mut dirs = BTreeSet::new();
    for item in &d.inventory {
        let path = app.join(&item.path);
        for p in path.ancestors().skip(1).take_while(|p| *p != app) {
            dirs.insert(p.to_owned());
        }
        expected.insert(path, item);
    }
    let mut pending = vec![app.to_owned()];
    let mut remaining = d.archive.expanded_max_bytes;
    while let Some(dir) = pending.pop() {
        let m = dir.symlink_metadata()?;
        ensure!(
            m.is_dir()
                && dir.canonicalize()? == dir
                && m.mode() & 0o6022 == 0
                && (mounted || m.uid() == uid()),
            "blocked"
        );
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            let m = path.symlink_metadata()?;
            ensure!(mounted || m.uid() == uid(), "blocked");
            if m.is_dir() {
                ensure!(dirs.remove(&path), "blocked");
                pending.push(path);
                continue;
            }
            let item = expected.remove(&path).context("blocked")?;
            ensure!(m.mode() & 0o7777 == item.mode, "blocked");
            if let Some(target) = &item.target {
                ensure!(
                    m.is_symlink()
                        && m.nlink() == 1
                        && fs::read_link(&path)?.as_os_str() == target.as_str()
                        && path.canonicalize()?.starts_with(app),
                    "blocked"
                );
            } else {
                ensure!(
                    path.canonicalize()? == path && m.is_file() && m.mode() & 0o6022 == 0,
                    "blocked"
                );
                let expected_sum = item.sha256.as_deref().context("blocked")?;
                if pins.contains(&path) {
                    ensure!(m.len() <= remaining, "blocked");
                    verified.verify(&path, expected_sum, &m)?;
                } else {
                    let file = regular(&path, remaining)?;
                    let opened = file.metadata()?;
                    ensure!(
                        (opened.dev(), opened.ino()) == (m.dev(), m.ino())
                            && opened.mode() == m.mode(),
                        "blocked"
                    );
                    ensure!(hash(file, remaining)? == expected_sum, "blocked");
                }
                remaining = remaining.checked_sub(m.len()).context("blocked")?;
            }
        }
    }
    ensure!(expected.is_empty() && dirs.is_empty(), "blocked");
    let base = app.join(BASE);
    let versions: Value = serde_json::from_slice(&read(&base.join("versions.json"), 4096)?)?;
    ensure!(versions == serde_json::to_value(&d.components)?, "blocked");
    let manifest: Value = serde_json::from_slice(&read(&base.join("manifest.json"), 16384)?)?;
    ensure!(
        manifest.as_object().is_some_and(|v| v.len() == 5),
        "blocked"
    );
    for (name, pin) in &d.pins {
        ensure!(
            manifest[name] == serde_json::json!({"path":pin.path,"sha256":pin.sha256}),
            "blocked"
        );
        if !fixture && pin.expected_code_requirements != "sealed-resource" {
            let path = base.join(&pin.path);
            verify_requirement(&path, &pin.expected_code_requirements)?;
            run(Command::new("/usr/bin/lipo")
                .arg(path)
                .args(["-verify_arch", "arm64"]))?;
        }
    }
    if !fixture {
        run(Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app))?;
        run(Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(app))?;
    }
    Ok(verified)
}
