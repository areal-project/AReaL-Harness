//! 所有路径逐段打开。复制和发布只使用已验证父目录的描述符。
use super::*;
use rustix::fs::{self, AtFlags, Mode, OFlags};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::Component,
};

const FLAGS: OFlags = OFlags::NOFOLLOW
    .union(OFlags::CLOEXEC)
    .union(OFlags::NONBLOCK);
const DIR: OFlags = FLAGS.union(OFlags::DIRECTORY).union(OFlags::RDONLY);
pub(super) const LIMIT: u64 = 64 << 20;
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
pub(super) struct Pin {
    dev: u64,
    ino: u64,
}
impl Pin {
    pub fn of(f: &File) -> Result<Self> {
        let m = f.metadata()?;
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
        })
    }
}
fn check(f: &File) -> Result<()> {
    let m = f.metadata()?;
    ensure!(
        m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o022 == 0
            && (m.is_dir() || (m.is_file() && m.nlink() == 1)),
        "unsafe cutover file or directory"
    );
    Ok(())
}
fn open_dir(path: &Path, create: bool) -> Result<File> {
    ensure!(path.is_absolute(), "absolute path required");
    let mut dir = File::open("/")?;
    for part in path.components().skip(1) {
        let Component::Normal(name) = part else {
            anyhow::bail!("invalid path component")
        };
        let fd = match fs::openat(&dir, name, DIR, Mode::empty()) {
            Err(rustix::io::Errno::NOENT) if create => {
                check(&dir).or_else(|e| {
                    if dir.metadata()?.mode() & 0o1000 != 0 {
                        Ok(())
                    } else {
                        Err(e)
                    }
                })?;
                fs::mkdirat(&dir, name, Mode::RWXU)?;
                dir.sync_all()?;
                fs::openat(&dir, name, DIR, Mode::empty())?
            }
            r => r.map_err(io::Error::from)?,
        };
        dir = fd.into();
    }
    check(&dir).with_context(|| format!("directory {}", path.display()))?;
    Ok(dir)
}
fn optional<T>(v: Result<T>) -> Result<Option<T>> {
    match v {
        Ok(x) => Ok(Some(x)),
        Err(e)
            if e.downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}
pub(super) fn mkdir(p: &Path) -> Result<File> {
    open_dir(p, true)
}
pub(super) fn directory(p: &Path) -> Result<Option<Pin>> {
    optional(open_dir(p, false))?
        .as_ref()
        .map(Pin::of)
        .transpose()
}
fn parent(p: &Path, create: bool) -> Result<(File, &std::ffi::OsStr)> {
    Ok((
        open_dir(p.parent().context("missing parent")?, create)?,
        p.file_name().context("missing name")?,
    ))
}
fn open(p: &Path, flags: OFlags) -> Result<File> {
    let (d, n) = parent(p, flags.contains(OFlags::CREATE))?;
    let f: File = fs::openat(&d, n, FLAGS | flags, Mode::RUSR | Mode::WUSR)
        .map_err(io::Error::from)?
        .into();
    check(&f).with_context(|| format!("unsafe entry {}", p.display()))?;
    Ok(f)
}
pub(super) fn entries(p: &Path) -> Result<Vec<PathBuf>> {
    let Some(dir) = optional(open_dir(p, false))? else {
        return Ok(vec![]);
    };
    let mut paths = Vec::new();
    for e in fs::Dir::read_from(&dir)? {
        let e = e?;
        let n = e.file_name().to_str()?;
        if n != "." && n != ".." {
            ensure!(paths.len() < 1_000_000, "too many entries");
            paths.push(p.join(n));
        }
    }
    paths.sort();
    Ok(paths)
}
pub(super) fn read<T: serde::de::DeserializeOwned>(p: &Path) -> Result<Option<T>> {
    let Some(f) = optional(open(p, OFlags::RDONLY))? else {
        return Ok(None);
    };
    ensure!(
        f.metadata()?.is_file() && f.metadata()?.len() <= LIMIT,
        "invalid metadata at {}",
        p.display()
    );
    let mut bytes = vec![];
    f.take(LIMIT + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= LIMIT);
    Ok(Some(serde_json::from_slice(&bytes).with_context(|| {
        format!("invalid metadata at {}", p.display())
    })?))
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Stamp {
    pub pin: Pin,
    pub size: u64,
    pub sha256: String,
}
fn stream(mut f: File, mut out: impl Write) -> Result<Stamp> {
    let meta = f.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= 1 << 40,
        "invalid Store file"
    );
    let mut hash = Sha256::new();
    let mut buf = vec![0; 128 * 1024];
    let mut left = meta.len();
    while left > 0 {
        let n = left.min(buf.len() as u64) as usize;
        f.read_exact(&mut buf[..n])?;
        hash.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        left -= n as u64;
    }
    ensure!(f.metadata()?.len() == meta.len(), "file changed");
    Ok(Stamp {
        pin: Pin::of(&f)?,
        size: meta.len(),
        sha256: format!("{:x}", hash.finalize()),
    })
}
pub(super) fn stamp(p: &Path) -> Result<Option<Stamp>> {
    optional(open(p, OFlags::RDONLY))?
        .map(|f| stream(f, io::sink()))
        .transpose()
}
pub(super) fn atomic(p: &Path, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let (d, n) = parent(p, true)?;
    let tmp = format!(".cutover-{}", Uuid::new_v4());
    let mut f: File = fs::openat(
        &d,
        &tmp,
        FLAGS | OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY,
        Mode::RUSR | Mode::WUSR,
    )?
    .into();
    let result = (|| {
        write(&mut f)?;
        f.sync_all()?;
        ensure!(
            Pin::of(&d)? == Pin::of(&parent(p, false)?.0)?,
            "parent replaced"
        );
        fs::renameat(&d, &tmp, &d, n)?;
        d.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::unlinkat(&d, &tmp, AtFlags::empty());
    }
    result
}
pub(super) fn save(p: &Path, v: &impl Serialize) -> Result<()> {
    atomic(p, |out| Ok(serde_json::to_writer(out, v)?))
}
pub(super) fn copy(src: &Path, dst: &Path, expected: &Stamp) -> Result<()> {
    atomic(dst, |out| {
        ensure!(
            stream(open(src, OFlags::RDONLY)?, out)? == *expected,
            "source changed"
        );
        Ok(())
    })
}
pub(super) fn switch(from: &Path, to: &Path) -> Result<()> {
    let (d, n) = parent(from, false)?;
    ensure!(from.parent() == to.parent() && directory(to)?.is_none());
    fs::renameat(&d, n, &d, to.file_name().unwrap())?;
    d.sync_all()?;
    Ok(())
}
pub(super) fn remove(p: &Path) -> Result<()> {
    let (d, n) = parent(p, false)?;
    fs::unlinkat(&d, n, AtFlags::empty())?;
    d.sync_all()?;
    Ok(())
}
#[derive(Default)]
pub(super) struct Locks(BTreeMap<PathBuf, File>);
impl Locks {
    pub fn acquire(&mut self, p: PathBuf) -> Result<()> {
        if self.0.contains_key(&p) {
            return Ok(());
        }
        let f = open(&p, OFlags::CREATE | OFlags::RDWR)?;
        storage::try_lock_exclusive_handoff(&f)
            .with_context(|| format!("active writer at {}", p.display()))?;
        storage::check_lock_identity(&f, &p)?;
        self.0.insert(p, f);
        Ok(())
    }
    pub fn verify(&self) -> Result<()> {
        for (p, f) in &self.0 {
            storage::check_lock_identity(f, p)?;
            ensure!(Pin::of(&open(p, OFlags::RDONLY)?)? == Pin::of(f)?);
        }
        Ok(())
    }
    pub fn host(home: &Path) -> Result<Self> {
        mkdir(home)?;
        let mut locks = Self::default();
        locks.acquire(home.join("host.lock"))?;
        locks.owners(home)?;
        Ok(locks)
    }
    pub fn startup(home: &Path, lock: &File) -> Result<Self> {
        storage::check_lock_identity(lock, &home.join("host.lock"))?;
        let mut locks = Self::default();
        locks.0.insert(home.join("host.lock"), lock.try_clone()?);
        locks.owners(home)?;
        Ok(locks)
    }
    fn owners(&mut self, home: &Path) -> Result<()> {
        for path in ["host/local-relay/writer.lock", "host/vault-master.lock"] {
            self.acquire(home.join(path))?;
        }
        Ok(())
    }
    pub fn project(&mut self, home: &Path, r: &ProjectRegistration) -> Result<()> {
        let id = service(&r.data_dir);
        let registry = storage::registry(home, &id)?;
        self.acquire(registry.join("start.lock"))?;
        if directory(&r.data_dir)?.is_some() {
            for name in ["service.lock", "owner.lock"] {
                self.acquire(r.data_dir.join(name))?;
            }
        }
        self.verify()?;
        areal_local_service::retirement::verify_cutover_registry(
            &registry,
            &id,
            &r.data_dir,
            &r.workspace,
        )
    }
}
pub(super) fn is_dir(p: &Path) -> Result<bool> {
    Ok(open(p, OFlags::RDONLY)?.metadata()?.is_dir())
}
impl Locks {
    pub fn relocate(&mut self, from: &Path, to: &Path) {
        for name in ["service.lock", "owner.lock"] {
            if let Some(file) = self.0.remove(&from.join(name)) {
                self.0.insert(to.join(name), file);
            }
        }
    }
}
pub(super) fn clean(p: &Path) -> Result<()> {
    let (d, n) = parent(p, false)?;
    let dir = open_dir(p, false)?;
    for child in entries(p)? {
        if is_dir(&child)? {
            clean(&child)?;
        } else {
            remove(&child)?;
        }
    }
    ensure!(Some(Pin::of(&dir)?) == directory(p)?);
    fs::unlinkat(&d, n, AtFlags::REMOVEDIR)?;
    d.sync_all()?;
    Ok(())
}

impl Locks {
    pub fn pins(&self) -> Result<BTreeMap<PathBuf, Pin>> {
        self.0
            .iter()
            .map(|(p, f)| Ok((p.clone(), Pin::of(f)?)))
            .collect()
    }
}
pub(super) fn verify_lock(p: &Path, pin: Pin) -> Result<()> {
    ensure!(
        Pin::of(&open(p, OFlags::RDONLY)?)? == pin,
        "lock changed {}",
        p.display()
    );
    Ok(())
}
pub(super) fn size(p: &Path) -> Result<u64> {
    Ok(open(p, OFlags::RDONLY)?.metadata()?.len())
}
