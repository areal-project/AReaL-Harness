//! 归档按序号保存文件内容，路径只进私有清单，不能把备份当作第二个 home。
use super::*;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    os::unix::fs::FileTypeExt,
};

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

#[derive(Default)]
struct Inventory {
    entries: Vec<Value>,
    sockets: Vec<PathBuf>,
    caches: Vec<Value>,
}

// 浏览器的持久分区还保存 Cookie、站点数据和代际。只排除清缓存操作可删除的目录和按摘要暂存的发行包。
fn cache(path: &Path, short: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(short) else {
        return false;
    };
    let parts: Vec<_> = relative
        .iter()
        .skip(1)
        .map(|s| s.to_str().unwrap_or(""))
        .collect();
    let digest = |s: &str| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    };
    match parts.as_slice() {
        ["runtime", "bundles", id, "AReaL Harness GUI.app"]
        | [
            "runtime",
            "browser",
            "darwin-arm64",
            id,
            "AReaL Browser Runtime.app",
        ] => digest(id),
        ["browser", partition, "cache"]
        | [
            "browser",
            partition,
            "data",
            "Default",
            "Cache" | "Code Cache" | "GPUCache",
        ] => partition.strip_prefix("workspace-").is_some_and(digest),
        _ => false,
    }
}

// 只计入已排除应用包中的相对别名。逐段检查可阻断先离开包再返回的路径，
// 对每个前缀核验真实位置，避免中间链接改变后续 .. 的含义。
fn bundle_alias(bundle: &Path, path: &Path) -> Result<bool> {
    if bundle.extension().is_none_or(|ext| ext != "app") {
        return Ok(false);
    }
    let target = fs::read_link(path)?;
    if target.is_absolute() {
        return Ok(false);
    }
    let mut resolved = path.parent().context("missing link parent")?.to_owned();
    for component in target.components() {
        resolved.push(component);
        resolved = resolved.canonicalize()?;
        if !resolved.starts_with(bundle) {
            return Ok(false);
        }
    }
    Ok(resolved != bundle && path.canonicalize()? == resolved)
}

fn cache_bytes(root: &Path, path: &Path) -> Result<u64> {
    let mut bytes = 0u64;
    for child in children(path)? {
        let meta = child.symlink_metadata()?;
        ensure!(
            meta.uid() == unsafe { libc::geteuid() },
            "foreign cache entry"
        );
        let size = if meta.is_dir() {
            cache_bytes(root, &child)?
        } else {
            ensure!(
                meta.is_file() || (meta.is_symlink() && bundle_alias(root, &child)?),
                "unsupported cache entry"
            );
            meta.len()
        };
        bytes = bytes.checked_add(size).context("cache size overflow")?;
    }
    Ok(bytes)
}

fn collect(
    path: &Path,
    short: &Path,
    dest: &Path,
    inventory: &mut Inventory,
    verify: bool,
) -> Result<()> {
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.uid() == unsafe { libc::geteuid() },
        "foreign archive entry"
    );
    let mut entry = json!({"source":path.to_str().context("non UTF-8 archive path")?, "mode":meta.mode() & 0o777});
    if meta.is_dir() && cache(path, short) {
        inventory
            .caches
            .push(json!({"source":path,"bytes":cache_bytes(path,path)?}));
        return Ok(());
    }
    if meta.is_dir() {
        entry["type"] = json!("directory");
        inventory.entries.push(entry);
        for child in children(path)? {
            collect(&child, short, dest, inventory, verify)?;
        }
        return Ok(());
    } else if meta.file_type().is_socket() {
        offline::verify_dead_socket(path, &meta)?;
        inventory.sockets.push(path.to_owned());
        return Ok(());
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
        let blob = format!("{:08}.blob", inventory.entries.len());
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
    inventory.entries.push(entry);
    Ok(())
}

pub(super) fn backup(roots: &Roots, abandoned: &[offline::Abandoned]) -> Result<(PathBuf, String)> {
    let dest = tempfile::Builder::new()
        .prefix("spaces-backup-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(&roots.default)?;
    let manifest = dest.path().join("manifest.json");
    let inventory = |verify| -> Result<Vec<u8>> {
        let mut files = Inventory::default();
        for path in [&roots.long, &roots.short] {
            if exists(path)? {
                collect(path, &roots.short, dest.path(), &mut files, verify)?;
            }
        }
        Ok(serde_json::to_vec(
            &json!({"version":1,"long":roots.long,"short":roots.short,"entries":files.entries,
                "excludedCaches":files.caches,"skippedDeadSockets":files.sockets,"abandonedHosts":abandoned}),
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
