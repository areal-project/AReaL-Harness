//! 仅随当前 Host 部署存活。命中只省去内容哈希，路径、权限与打开的文件身份每次都要验证。
use super::runtime_store::tree;
use anyhow::{Result, ensure};
use std::{
    collections::BTreeMap,
    fs::Metadata,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
    mode: u32,
}

impl Identity {
    fn read(metadata: &Metadata) -> Result<Self> {
        ensure!(
            metadata.is_file()
                && metadata.nlink() == 1
                && metadata.mode() & 0o6022 == 0
                && metadata.mode() & 0o111 != 0,
            "FORBIDDEN"
        );
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            // 原地改写可还原 mtime，因此还要比较内核维护的变更时间。
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            mode: metadata.mode(),
        })
    }
}

#[derive(Default)]
pub(super) struct VerifiedBinaries {
    entries: BTreeMap<PathBuf, (String, Identity)>,
    #[cfg(test)]
    hashes: usize,
}

impl VerifiedBinaries {
    pub(super) fn verify(
        &mut self,
        path: &Path,
        expected: &str,
        metadata: &Metadata,
    ) -> Result<()> {
        ensure!(
            path.canonicalize()?.as_os_str() == path.as_os_str(),
            "FORBIDDEN"
        );
        let identity = Identity::read(metadata)?;
        let file = tree::regular(path, identity.size)?;
        ensure!(Identity::read(&file.metadata()?)? == identity, "FORBIDDEN");
        let hit = self
            .entries
            .get(path)
            .is_some_and(|(pin, prior)| pin == expected && prior == &identity);
        if !hit {
            #[cfg(test)]
            {
                self.hashes += 1;
            }
            ensure!(
                tree::hash(file.try_clone()?, identity.size)? == expected,
                "FORBIDDEN"
            );
        }
        ensure!(
            Identity::read(&file.metadata()?)? == identity
                && Identity::read(&path.symlink_metadata()?)? == identity
                && path.canonicalize()?.as_os_str() == path.as_os_str(),
            "FORBIDDEN"
        );
        if !hit {
            self.entries
                .insert(path.to_owned(), (expected.to_owned(), identity));
        }
        Ok(())
    }

    pub(super) fn recheck(&mut self) -> Result<()> {
        let pins: Vec<_> = self
            .entries
            .iter()
            .map(|(path, (pin, _))| (path.clone(), pin.clone()))
            .collect();
        for (path, pin) in pins {
            self.verify(&path, &pin, &path.symlink_metadata()?)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use areal_local_service::storage::digest;
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
        time::Duration,
    };

    #[test]
    fn verify_reuses_only_stable_files_and_matching_pins() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let node = root.join("node");
        let pin = digest(b"good");
        let write = |path: &Path, bytes: &[u8]| -> Result<()> {
            fs::write(path, bytes)?;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
            Ok(())
        };
        let mut cache = VerifiedBinaries::default();
        write(&node, b"evil")?;
        assert!(cache.verify(&node, &pin, &node.metadata()?).is_err());
        assert_eq!(cache.hashes, 1);
        write(&node, b"good")?;
        cache.verify(&node, &pin, &node.metadata()?)?;
        cache.recheck()?;
        assert_eq!(cache.hashes, 2);
        let mut fresh = VerifiedBinaries::default();
        fresh.verify(&node, &pin, &node.metadata()?)?;
        assert_eq!(fresh.hashes, 1);
        assert!(
            cache
                .verify(&node, &digest(b"evil"), &node.metadata()?)
                .is_err()
        );
        assert_eq!(cache.hashes, 3);
        let modified = node.metadata()?.modified()? - Duration::from_secs(2);
        fs::File::open(&node)?.set_modified(modified)?;
        cache.recheck()?;
        assert_eq!(cache.hashes, 4);
        let replaced = root.join("replacement");
        write(&replaced, b"evil")?;
        fs::File::open(&replaced)?.set_modified(modified)?;
        fs::rename(&replaced, &node)?;
        assert!(cache.recheck().is_err());
        assert_eq!(cache.hashes, 5);
        write(&node, b"longer")?;
        assert!(cache.recheck().is_err());
        assert_eq!(cache.hashes, 6);
        write(&node, b"good")?;
        cache.recheck()?;
        let saved = node.metadata()?.modified()?;
        fs::write(&node, b"evil")?;
        fs::File::open(&node)?.set_modified(saved)?;
        assert!(cache.recheck().is_err());
        assert_eq!(cache.hashes, 8);
        write(&node, b"good")?;
        cache.recheck()?;
        fs::hard_link(&node, &replaced)?;
        assert!(cache.recheck().is_err());
        fs::remove_file(&replaced)?;
        fs::set_permissions(&node, fs::Permissions::from_mode(0o777))?;
        assert!(cache.recheck().is_err());
        fs::rename(&node, &replaced)?;
        write(&replaced, b"good")?;
        symlink(&replaced, &node)?;
        assert!(cache.recheck().is_err());
        Ok(())
    }
}
