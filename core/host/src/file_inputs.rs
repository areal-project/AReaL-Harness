//! 本地投影按读前文件身份失效；新建、原子替换、原地写入与权限变化都需要重新读取。
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Stamp {
    entry: FileIdentity,
    target: Option<FileIdentity>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FileIdentity(u64, u64, i64, i64, i64, i64, u64, u32, u32);
impl From<fs::Metadata> for FileIdentity {
    fn from(m: fs::Metadata) -> Self {
        Self(
            m.dev(),
            m.ino(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
            m.len(),
            m.mode(),
            m.uid(),
        )
    }
}
pub(crate) fn stamp(path: &Path) -> io::Result<Option<Stamp>> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            let target = if m.is_symlink() {
                fs::metadata(path).ok().map(FileIdentity::from)
            } else {
                None
            };
            Ok(Some(Stamp {
                entry: m.into(),
                target,
            }))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
#[derive(Default)]
pub(crate) struct FileInputs(Vec<(PathBuf, Option<Stamp>)>);
impl FileInputs {
    pub(crate) fn watch(&mut self, path: PathBuf) -> io::Result<()> {
        let revision = stamp(&path)?;
        self.0.push((path, revision));
        Ok(())
    }
    pub(crate) fn current(&self) -> bool {
        self.0
            .iter()
            .all(|(path, before)| stamp(path).is_ok_and(|after| after == *before))
    }
}
