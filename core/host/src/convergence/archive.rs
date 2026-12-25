//! 归档按序号保存文件内容，路径和链接目标只进私有清单，不能把备份当作第二个 home。
use super::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

fn copy_digest(mut source: File, mut target: impl Write) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let n = source.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        target.write_all(&buffer[..n])?;
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn collect(path: &Path, dest: &Path, files: &mut Vec<Value>, verify: bool) -> Result<()> {
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.uid() == unsafe { libc::geteuid() },
        "foreign archive entry"
    );
    let mut entry = json!({"source":path.to_str().context("non UTF-8 archive path")?, "mode":meta.mode() & 0o777});
    if meta.is_dir() {
        entry["type"] = json!("directory");
        files.push(entry);
        for child in children(path)? {
            collect(&child, dest, files, verify)?;
        }
        return Ok(());
    } else if meta.is_symlink() {
        entry["type"] = json!("symlink");
        entry["target"] = serde_json::to_value(fs::read_link(path)?)?;
    } else {
        ensure!(
            meta.is_file(),
            "live socket or unsupported entry in archive"
        );
        let source = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let opened = source.metadata()?;
        ensure!(
            opened.is_file() && opened.dev() == meta.dev() && opened.ino() == meta.ino(),
            "archive source changed"
        );
        let blob = format!("{:08}.blob", files.len());
        let output = dest.join(&blob);
        let digest = if verify {
            let digest = copy_digest(source, std::io::sink())?;
            ensure!(
                digest == copy_digest(File::open(output)?, std::io::sink())?,
                "cold backup verification failed"
            );
            digest
        } else {
            let mut target = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(output)?;
            let digest = copy_digest(source, &mut target)?;
            target.sync_all()?;
            digest
        };
        entry["type"] = json!("file");
        entry["blob"] = json!(blob);
        entry["sha256"] = json!(digest);
        entry["size"] = json!(meta.len());
    }
    files.push(entry);
    Ok(())
}

pub(super) fn backup(roots: &Roots) -> Result<(PathBuf, String)> {
    let dest = tempfile::Builder::new()
        .prefix("spaces-backup-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(&roots.default)?;
    let manifest = dest.path().join("manifest.json");
    let inventory = |verify| -> Result<Vec<u8>> {
        let mut files = Vec::new();
        for path in [&roots.long, &roots.short] {
            if exists(path)? {
                collect(path, dest.path(), &mut files, verify)?;
            }
        }
        Ok(serde_json::to_vec(
            &json!({"version":1,"long":roots.long,"short":roots.short,"entries":files}),
        )?)
    };
    let bytes = inventory(false)?;
    storage::write_bytes(&manifest, &bytes)?;
    ensure!(
        fs::read(&manifest)? == bytes && bytes == inventory(true)?,
        "archive inventory changed"
    );
    File::open(dest.path())?.sync_all()?;
    File::open(&roots.default)?.sync_all()?;
    Ok((dest.keep(), storage::digest(&bytes)))
}
