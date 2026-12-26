use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::unix::fs::{MetadataExt, OpenOptionsExt, symlink},
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Source {
    pub core_home: PathBuf,
    pub source_id: String,
    pub fence_digest: String,
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Takeover {
    source: Source,
    destination: PathBuf,
}

impl Source {
    fn verify(&self) -> Result<PathBuf> {
        let dir = self.core_home.join("relay-service/local");
        ensure!(dir.canonicalize()? == dir, "Relay source directory changed");
        let fence = storage::read_bytes(&self.core_home.join("provider-credentials.json"))?
            .context("Relay source fence missing")?;
        ensure!(
            storage::digest(&fence) == self.fence_digest,
            "Relay source fence changed"
        );
        Ok(dir)
    }
}

// 桌面内嵌的 Relay 直接打开 SQLite；其 Chromium 单实例锁与独立 runner 的锁分别占住。
// 原锁是符号链接，rename 目录不能替换它。非空标记目录同时阻止旧桌面重新取得此锁。
fn freeze_desktop(source: &Source, plan: &Takeover) -> Result<()> {
    let profile = source.core_home.join(".service-user-data");
    if !profile.try_exists()? {
        storage::private_dir(&profile)?;
    }
    File::open(&source.core_home)?.sync_all()?;
    let meta = fs::symlink_metadata(&profile)?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
        "invalid Desktop singleton directory"
    );
    let lock = profile.join("SingletonLock");
    match fs::symlink_metadata(&lock) {
        Ok(meta) => ensure!(
            meta.is_dir() && storage::read::<Takeover>(&lock.join("takeover.json"))? == *plan,
            "original Desktop singleton is occupied"
        ),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let stage = tempfile::Builder::new()
                .prefix(".takeover-")
                .tempdir_in(&profile)?;
            storage::write(&stage.path().join("takeover.json"), plan)?;
            fs::rename(stage.path(), lock).context("original Desktop singleton is occupied")?;
            File::open(profile)?.sync_all()?;
        }
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

// 两种旧写者均用 O_EXCL 创建锁，托管启动器还拒绝非 PID 内容。
// 指向持久接管记录的锁可跨进程退出保留，重试只认原目标。
fn freeze(dir: &Path, marker: &Path) -> Result<()> {
    for name in ["admin.lock", "server.lock"] {
        let lock = dir.join(name);
        match symlink(marker, &lock) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                ensure!(
                    fs::read_link(lock).ok().as_deref() == Some(marker),
                    "original Relay writer still owns {name}"
                );
            }
            Err(e) => return Err(e.into()),
        }
    }
    File::open(dir)?.sync_all()?;
    Ok(())
}

fn copy_store(from: &Path, to: &Path, root: bool) -> Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if root && matches!(name.to_str(), Some("server.lock" | "admin.lock")) {
            continue;
        }
        ensure!(
            !root
                || !matches!(
                    name.to_str(),
                    Some(
                        "server.lock.guard"
                            | "restore.sqlite"
                            | "restore.sqlite-wal"
                            | "restore.sqlite-shm"
                            | "takeover.json"
                    )
                ),
            "unresolved Relay store operation"
        );
        let dest = to.join(name);
        if entry.file_type()?.is_dir() {
            storage::private_dir(&dest)?;
            copy_store(&entry.path(), &dest, false)?;
        } else {
            let mut source = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(entry.path())?;
            let meta = source.metadata()?;
            ensure!(
                meta.is_file() && meta.uid() == unsafe { libc::geteuid() },
                "invalid Relay data file"
            );
            let mut target = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(dest)?;
            ensure!(
                io::copy(&mut source, &mut target)? == meta.len(),
                "Relay file changed during takeover"
            );
            target.sync_all()?;
        }
    }
    File::open(to)?.sync_all()?;
    Ok(())
}

pub(crate) fn completed_source(home: &Path, id: &str) -> Result<Option<Source>> {
    let directory = home.join("host/local-relay");
    let Some(receipt) =
        storage::read_optional::<Takeover>(&directory.join("takeover-completed.json"))?
    else {
        return Ok(None);
    };
    ensure!(
        receipt.source.source_id == id && receipt.destination == directory.join("data"),
        "Relay takeover owner changed"
    );
    Ok(Some(receipt.source))
}

fn verify_destination(data: &Path, plan: &Takeover) -> Result<()> {
    ensure!(
        data.canonicalize()? == data
            && storage::read::<Takeover>(&data.join("takeover.json"))? == *plan
            && fs::symlink_metadata(data.join("relay.sqlite"))?.is_file(),
        "Host Relay data missing or replaced"
    );
    Ok(())
}

pub(super) fn acquire(directory: &Path, source: Option<&Source>) -> Result<(File, PathBuf)> {
    let home = directory
        .parent()
        .and_then(Path::parent)
        .context("missing relay home")?;
    let tracked = areal_local_service::inventory::tracked(home)?;
    if tracked {
        areal_local_service::inventory::load(home)?;
    } else {
        storage::private_dir(directory)?;
    }
    let lease = storage::open_private(&directory.join("writer.lock"), !tracked)?;
    lease
        .try_lock_exclusive()
        .context("local Relay writer is still owned")?;
    storage::check_lock_identity(&lease, &directory.join("writer.lock"))?;
    let data = directory.join("data");
    let marker = directory.join("takeover.json");
    let saved: Option<Takeover> = storage::read_optional(&marker)?;
    let done = directory.join("takeover-completed.json");
    let completed: Option<Takeover> = storage::read_optional(&done)?;
    let Some(source) = source else {
        ensure!(
            saved.is_none() && completed.is_none(),
            "original Relay source missing"
        );
        storage::private_dir(&data)?;
        return Ok((lease, data));
    };
    let plan = Takeover {
        source: source.clone(),
        destination: data.clone(),
    };
    if let Some(completed) = completed {
        ensure!(
            completed == plan && saved.as_ref() == Some(&plan),
            "Relay takeover receipt changed"
        );
        verify_destination(&data, &plan)?;
        return Ok((lease, data));
    }
    let original = source.verify()?;
    if let Some(saved) = saved {
        ensure!(saved == plan, "Relay takeover source changed");
    } else {
        ensure!(
            !data.try_exists()?,
            "existing Host Relay data conflicts with takeover"
        );
        storage::write(&marker, &plan)?;
    }
    freeze_desktop(source, &plan)?;
    freeze(&original, &marker)?;
    if data.try_exists()? {
        verify_destination(&data, &plan)?;
    } else {
        ensure!(
            fs::symlink_metadata(original.join("relay.sqlite"))?.is_file(),
            "original Relay database missing"
        );
        let stage = tempfile::Builder::new()
            .prefix(".takeover-")
            .tempdir_in(directory)?;
        copy_store(&original, stage.path(), true)?;
        let mut header = [0; 16];
        std::io::Read::read_exact(
            &mut File::open(stage.path().join("relay.sqlite"))?,
            &mut header,
        )?;
        ensure!(
            &header == b"SQLite format 3\0",
            "invalid original Relay database"
        );
        storage::write(&stage.path().join("takeover.json"), &plan)?;
        source.verify()?;
        fs::rename(stage.path(), &data)?;
        File::open(directory)?.sync_all()?;
    }
    storage::write(&done, &plan)?;
    Ok((lease, data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn fixture() -> (tempfile::TempDir, Source, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let core_home = root.path().canonicalize().unwrap().join("original");
        let original = core_home.join("relay-service/local");
        storage::private_dir(&original).unwrap();
        storage::write_bytes(
            &core_home.join("provider-credentials.json"),
            b"original fence",
        )
        .unwrap();
        let source = Source {
            core_home,
            source_id: uuid::Uuid::new_v4().to_string(),
            fence_digest: storage::digest(b"original fence"),
        };
        let host = root.path().canonicalize().unwrap().join("host/local-relay");
        (root, source, original, host)
    }
    fn database(path: &Path, sql: &str) -> String {
        let result = Command::new("node").arg("-e").arg("const db=new(require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec(process.argv[2]); console.log(JSON.stringify(db.prepare('SELECT * FROM rooms').all())); db.close();").arg(path.join("relay.sqlite")).arg(sql).output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap()
    }
    #[test]
    fn interrupted_takeover_keeps_room_history_and_restarts_from_host_database() {
        let (_root, source, original, host) = fixture();
        let rows = database(
            &original,
            "CREATE TABLE rooms(room,device,active); INSERT INTO rooms VALUES('old room','paired phone',0)",
        );
        storage::write_bytes(&original.join("server.lock"), b"held").unwrap();
        assert!(acquire(&host, Some(&source)).is_err());
        assert!(!host.join("data").exists());
        fs::remove_file(original.join("server.lock")).unwrap();
        let (lease, data) = acquire(&host, Some(&source)).unwrap();
        assert_eq!(database(&data, ""), rows);
        assert!(acquire(&host, Some(&source)).is_err());
        let later = database(&data, "INSERT INTO rooms VALUES('new room','new phone',1)");
        drop(lease);
        // 数据目录改名后、父目录完成回执写入前中断。
        fs::remove_file(host.join("takeover-completed.json")).unwrap();
        let (_lease, data) = acquire(&host, Some(&source)).unwrap();
        assert_eq!(database(&data, ""), later);
        assert_eq!(database(&original, ""), rows);
        for name in ["server.lock", "admin.lock"] {
            assert!(File::create_new(original.join(name)).is_err());
        }
    }
    #[test]
    fn missing_database_changed_fence_and_active_desktop_block_publication() {
        let (_root, source, original, host) = fixture();
        let desktop = source.core_home.join(".service-user-data");
        storage::private_dir(&desktop).unwrap();
        symlink("original-host-pid", desktop.join("SingletonLock")).unwrap();
        assert!(
            acquire(&host, Some(&source))
                .unwrap_err()
                .to_string()
                .contains("singleton")
        );
        fs::remove_file(desktop.join("SingletonLock")).unwrap();
        assert!(acquire(&host, Some(&source)).is_err());
        assert!(!host.join("data").exists());
        database(&original, "CREATE TABLE rooms(room)");
        storage::write_bytes(
            &source.core_home.join("provider-credentials.json"),
            b"changed",
        )
        .unwrap();
        assert!(
            acquire(&host, Some(&source))
                .unwrap_err()
                .to_string()
                .contains("fence")
        );
        assert!(!host.join("data").exists());
        assert!(acquire(&host, None).is_err());
        assert!(
            acquire(&host.with_file_name("fresh"), None)
                .unwrap()
                .1
                .is_dir()
        );
    }
}
