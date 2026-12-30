use super::*;
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use std::time::{Duration, SystemTime};

const GRACE: Duration = Duration::from_secs(600);

#[derive(Default)]
pub(crate) struct Reclaimed {
    pub files: u64,
    pub bytes: u64,
}

impl Tasks {
    pub(crate) async fn collect_ledger(&self, owner: std::fs::File) -> anyhow::Result<Reclaimed> {
        // compact 在 persist 之前就会写索引和历史。整段提交都由同一把状态锁保护，
        // 阻塞任务还必须持有 Store 所有权，避免调用方取消后下一代开始写入。
        let state = self.state.clone().lock_owned().await;
        anyhow::ensure!(
            !self.frozen.load(Ordering::Acquire),
            "Task ledger requires reconciliation"
        );
        tokio::task::spawn_blocking(move || {
            let _owner = owner;
            state.collect_unreachable(GRACE)
        })
        .await?
    }
}

impl Snapshot {
    fn reachable(&self) -> anyhow::Result<BTreeSet<String>> {
        let mut live = BTreeSet::new();
        self.read_schedules()?;
        if let Some(summary) = &self.catalog.schedules {
            live.insert(summary.digest.clone());
        }
        if let Some(digest) = &self.catalog.preparations {
            self.read_leaf::<BTreeMap<String, areal_protocol::desktop::ThreadStart>>(digest)?;
            live.insert(digest.clone());
        }
        for (task_key, head) in &self.catalog.tasks {
            let task = self.load_body(task_key, head)?;
            live.insert(head.body.clone());
            self.visit_history_refs(&task.id, |_, digest| {
                live.insert(digest.into());
                Ok(())
            })?;
        }
        for head in self.catalog.receipts.values() {
            self.visit_index::<RequestReceipt>(
                head,
                None,
                |digest| {
                    live.insert(digest.into());
                    Ok(())
                },
                |_, _| Ok(()),
            )?;
        }
        let mut segments = BTreeSet::new();
        for head in self.catalog.bindings.values() {
            self.visit_index::<Binding>(
                head,
                None,
                |digest| {
                    live.insert(digest.into());
                    Ok(())
                },
                |binding, _| {
                    segments.insert(binding.segment.clone());
                    Ok(())
                },
            )?;
        }
        // 绑定只能指向已遍历的历史段。无法证明闭包完整时保留所有文件。
        anyhow::ensure!(
            segments.is_subset(&live),
            "Task binding outside published history"
        );
        Ok(live)
    }

    fn collect_unreachable(&self, grace: Duration) -> anyhow::Result<Reclaimed> {
        let Some(bytes) = catalog::published_root(&self.root)? else {
            return Ok(Reclaimed::default());
        };
        let published = Self::published_catalog(&self.root, &bytes)?;
        anyhow::ensure!(
            published.catalog.version == 6
                && serde_json::to_vec(&published.catalog)? == serde_json::to_vec(&self.catalog)?,
            "Task catalog changed before collection"
        );
        let dir = fs::open(
            self.root.join("desktop/task-ledger"),
            OFlags::DIRECTORY | OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let live = published.reachable()?;
        let cutoff = SystemTime::now() - grace;
        let mut reclaimed = Reclaimed::default();
        for entry in Dir::read_from(&dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if !valid_digest(name) || live.contains(name) {
                continue;
            }
            let stat = fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile || stat.st_nlink != 1
            {
                continue;
            }
            let modified = SystemTime::UNIX_EPOCH
                + Duration::new(stat.st_mtime.max(0) as u64, stat.st_mtime_nsec as u32);
            if modified >= cutoff {
                continue;
            }
            fs::unlinkat(&dir, name, AtFlags::empty())?;
            reclaimed.files += 1;
            reclaimed.bytes += stat.st_size as u64;
        }
        if reclaimed.files != 0 {
            fs::fsync(&dir)?;
        }
        Ok(reclaimed)
    }
}
