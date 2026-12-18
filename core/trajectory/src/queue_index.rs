//! 文件仍是队列权威；各进程持队列锁时消费失效通知，冷启动或通知轮转后重新对账。
use super::*;
use queue::Record;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
};

// 通知只服务于仍存活的内存索引。断电后所有读者都会从记录重建，无需单独 fsync。
const CHANGES: &str = ".queue-changes";
const LIMIT: u64 = 16 * 1024;
type Key = (u64, String);
#[derive(Default)]
pub(super) struct Index {
    records: BTreeMap<String, (Record, u64)>,
    fifo: BTreeSet<Key>,
    payloads: BTreeSet<Key>,
    pending: BTreeSet<Key>,
    terminal: BTreeMap<String, usize>,
    latest_ack: Option<Record>,
    used: u64,
}
impl Index {
    fn remove(&mut self, id: &str) {
        let Some((old, size)) = self.records.remove(id) else {
            return;
        };
        self.used -= size;
        let key = (old.created_at, old.id);
        self.fifo.remove(&key);
        self.payloads.remove(&key);
        self.pending.remove(&key);
        if old.terminal
            && let Some(count) = self.terminal.get_mut(&old.turn_id)
        {
            *count -= 1;
            if *count == 0 {
                self.terminal.remove(&old.turn_id);
            }
        }
    }
    fn insert(&mut self, record: Record) -> Result<()> {
        let size = serde_json::to_vec(&record)?.len() as u64
            + if record.payload_present {
                record.bytes as u64
            } else {
                0
            };
        self.remove(&record.id);
        let key = (record.created_at, record.id.clone());
        self.fifo.insert(key.clone());
        if record.payload_present {
            self.payloads.insert(key.clone());
            if matches!(record.status.as_str(), "pending" | "uploading") {
                self.pending.insert(key);
            }
        }
        if record.terminal {
            *self.terminal.entry(record.turn_id.clone()).or_default() += 1;
        }
        if record.status == "uploaded"
            && record.completion_sequence
                > self.latest_ack.as_ref().and_then(|r| r.completion_sequence)
        {
            self.latest_ack = Some(record.clone());
        }
        self.used += size;
        self.records.insert(record.id.clone(), (record, size));
        Ok(())
    }
    pub(super) fn candidates(&self) -> impl Iterator<Item = (&Record, bool)> {
        self.pending.iter().map(|(_, id)| {
            let r = &self.records[id].0;
            (r, self.terminal.contains_key(&r.turn_id))
        })
    }
    pub(super) fn prune(
        &mut self,
        config: &TrajectoryConfig,
        incoming: u64,
        new_record: bool,
        totals: &mut queue::Statistics,
    ) -> Result<()> {
        let root = &config.spool_dir;
        if let Some(ack) = &self.latest_ack
            && ack.completion_sequence > Some(totals.uploaded)
        {
            queue::recover_statistics(std::slice::from_ref(ack), totals);
            queue::save_stats(root, totals)?;
        }
        let budget = config
            .max_disk_bytes
            .saturating_sub(65536)
            .saturating_sub(incoming);
        while self.used > budget
            && let Some((_, id)) = self.payloads.first()
        {
            let mut r = self.records[id].0.clone();
            queue::remove_payload(root, &mut r)?;
            r.status = "evicted".into();
            r.next_attempt_at = None;
            r.error = Some("fifo_disk_limit".into());
            totals.evicted += 1;
            totals.last_error = r.error.clone();
            queue::save(root, &r)?;
            self.insert(r)?;
        }
        while self.used > budget
            || self.records.len() + usize::from(new_record) > config.max_records
        {
            let Some((_, id)) = self.fifo.first() else {
                break;
            };
            let mut r = self.records[id].0.clone();
            if r.payload_present {
                totals.evicted += 1;
                totals.last_error = Some("fifo_record_limit".into());
            }
            changed(root, &r.id)?;
            queue::remove_payload(root, &mut r)?;
            std::fs::remove_file(root.join(format!("record-{}.json", r.id)))?;
            self.remove(&r.id);
        }
        Ok(())
    }
}
struct Cached {
    root: PathBuf,
    // 保留原文件描述符，轮转期间 inode 不能被复用。
    file: File,
    offset: u64,
    index: Index,
}
thread_local! { static CACHE: RefCell<Option<Cached>> = const { RefCell::new(None) }; }
fn log(root: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(CHANGES))?;
    anyhow::ensure!(file.metadata()?.is_file(), "invalid trajectory change log");
    Ok(file)
}
pub(super) fn changed(root: &Path, id: &str) -> Result<()> {
    let uuid = uuid::Uuid::parse_str(id)?;
    if uuid.hyphenated().to_string() != id {
        // 磁盘记录沿用其原文件名；非标准 UUID 拼写不能通过二进制通知还原。
        return queue::atomic(root, CHANGES, &[]);
    }
    let mut file = log(root)?;
    let len = file.metadata()?.len();
    if len >= LIMIT || !len.is_multiple_of(16) {
        queue::atomic(root, CHANGES, uuid.as_bytes())?;
    } else {
        file.write_all(uuid.as_bytes())?;
    }
    Ok(())
}
pub(super) fn rebuild(root: &Path, records: Vec<Record>) -> Result<()> {
    queue::atomic(root, CHANGES, &[])?;
    let cached = Cached::new(root, log(root)?, records)?;
    CACHE.set(Some(cached));
    Ok(())
}
impl Cached {
    fn new(root: &Path, file: File, records: Vec<Record>) -> Result<Self> {
        let mut index = Index::default();
        for record in records {
            index.insert(record)?;
        }
        Ok(Self {
            root: root.into(),
            offset: file.metadata()?.len(),
            file,
            index,
        })
    }
}
// 调用者持有跨进程队列锁；只有轮转、首次访问或显式重建才会读取所有记录。
pub(super) fn with<T>(root: &Path, f: impl FnOnce(&mut Index) -> Result<T>) -> Result<T> {
    let mut file = log(root)?;
    let meta = file.metadata()?;
    CACHE.with_borrow_mut(|slot| {
        let mut cached = match slot.take() {
            Some(cached)
                if cached.root == root
                    && (cached.file.metadata()?.dev(), cached.file.metadata()?.ino())
                        == (meta.dev(), meta.ino())
                    && cached.offset <= meta.len()
                    && meta.len().is_multiple_of(16) =>
            {
                cached
            }
            _ => Cached::new(root, file.try_clone()?, queue::records(root, 0)?)?,
        };
        if cached.offset < meta.len() {
            file.seek(SeekFrom::Start(cached.offset))?;
            let mut bytes = Vec::new();
            file.take(LIMIT).read_to_end(&mut bytes)?;
            let (records, _) = bytes.as_chunks::<16>();
            let ids = records
                .iter()
                .copied()
                .map(uuid::Uuid::from_bytes)
                .collect::<BTreeSet<_>>();
            for id in ids {
                let id = id.to_string();
                let name = format!("record-{id}.json");
                match queue::read::<Record>(root, &name, 8192) {
                    Ok(r) if r.id == id => {
                        if !r.payload_present {
                            queue::remove_payload_file(root, &id)?;
                        }
                        cached.index.insert(r)?;
                    }
                    Err(e)
                        if e.downcast_ref::<std::io::Error>()
                            .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
                    {
                        queue::remove_payload_file(root, &id)?;
                        cached.index.remove(&id)
                    }
                    _ => anyhow::bail!("invalid trajectory record"),
                }
            }
            cached.offset = meta.len();
        }
        let value = f(&mut cached.index)?;
        *slot = Some(cached);
        Ok(value)
    })
}
pub(super) fn has_pending(root: &Path) -> Result<bool> {
    let _guard = queue::lock(root, ".queue.lock", true)?;
    with(root, |i| Ok(!i.pending.is_empty()))
}
