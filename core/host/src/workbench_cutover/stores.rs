use super::*;
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
pub(super) struct Tree {
    dirs: BTreeMap<PathBuf, disk::Pin>,
    files: BTreeMap<PathBuf, disk::Stamp>,
}
impl Tree {
    pub fn scan(root: &Path) -> Result<Self> {
        let mut tree = Self {
            dirs: BTreeMap::new(),
            files: BTreeMap::new(),
        };
        let mut stack = vec![root.to_owned()];
        while let Some(path) = stack.pop() {
            let rel = path.strip_prefix(root)?.to_path_buf();
            if disk::is_dir(&path)? {
                tree.dirs.insert(
                    rel,
                    disk::directory(&path)?.context("directory disappeared")?,
                );
                stack.extend(disk::entries(&path)?);
            } else {
                tree.files
                    .insert(rel, disk::stamp(&path)?.context("Store file disappeared")?);
            }
        }
        Ok(tree)
    }
    fn verify(&self, path: &Path) -> Result<()> {
        let other = Self::scan(path)?;
        ensure!(
            self.dirs.keys().eq(other.dirs.keys())
                && self.files.len() == other.files.len()
                && self.files.iter().all(|(rel, s)| other
                    .files
                    .get(rel)
                    .is_some_and(|o| o.sha256 == s.sha256 && o.size == s.size)),
            "Store digest mismatch {}",
            path.display()
        );
        Ok(())
    }
    fn copy(&self, src: &Path, dst: &Path) -> Result<()> {
        let size = self
            .files
            .values()
            .try_fold(0u64, |sum, f| sum.checked_add(f.size))
            .context("Store size overflow")?;
        ensure!(
            fs2::available_space(dst)? >= size,
            "ENOSPC staging {}",
            dst.display()
        );
        for path in self.dirs.keys() {
            disk::mkdir(&dst.join(path))?;
        }
        for (path, stamp) in &self.files {
            disk::copy(&src.join(path), &dst.join(path), stamp)?;
            checkpoint("copy");
        }
        self.verify(dst)
    }
}
impl Route {
    fn stage_path(&self) -> PathBuf {
        self.new.data_dir.with_file_name("state.staging")
    }
    fn source_valid(&self) -> Result<()> {
        if let Some(tree) = &self.store {
            ensure!(
                *tree == Tree::scan(&self.old.data_dir)?,
                "Store changed {}",
                self.old.data_dir.display()
            );
        } else if self.old.data_dir != self.new.data_dir {
            ensure!(
                disk::directory(&self.old.data_dir)?.is_none()
                    && disk::directory(&self.new.data_dir)?
                        .is_none_or(|pin| Some(pin) == self.staged),
                "unopened Store appeared during cutover"
            );
        }
        Ok(())
    }
    fn target(&self) -> Result<PathBuf> {
        let dst = &self.new.data_dir;
        let stage = self.stage_path();
        let dest = disk::directory(dst)?;
        let temp = disk::directory(&stage)?;
        ensure!(
            self.staged.is_some()
                && (dest == self.staged && temp.is_none() || temp == self.staged && dest.is_none()),
            "staging identity changed"
        );
        Ok(if dest.is_some() { dst.clone() } else { stage })
    }
}
impl Plan {
    pub(super) fn stage(&mut self, locks: &mut disk::Locks) -> Result<()> {
        for i in 0..self.routes.len() {
            let r = &self.routes[i];
            r.source_valid()?;
            // 已跟踪的目录须在登记发布前固定未打开项目的锁，沿用相同的暂存与切换流程。
            if r.store.is_none() && !manifest::tracked(&self.home)? {
                continue;
            }
            if r.old.data_dir == r.new.data_dir {
                continue;
            }
            let stage = r.stage_path();
            if r.staged.is_none() {
                ensure!(
                    self.phase == Phase::Planned && disk::directory(&r.new.data_dir)?.is_none(),
                    "unexpected target"
                );
                let parent = stage.parent().unwrap();
                disk::mkdir(parent)?;
                let marker = parent.join("cutover-job.json");
                if let Some(owner) = disk::read::<String>(&marker)? {
                    ensure!(owner == self.job, "foreign staging");
                    if let Some(pin) = disk::directory(&stage)? {
                        ensure!(
                            r.copying == Some(pin)
                                || r.copying.is_none() && disk::entries(&stage)?.is_empty(),
                            "foreign staging directory"
                        );
                        disk::clean(&stage)?;
                    }
                } else {
                    ensure!(disk::directory(&stage)?.is_none(), "unowned staging");
                    disk::save(&marker, &self.job)?;
                }
                let pin = disk::Pin::of(&disk::mkdir(&stage)?)?;
                self.routes[i].copying = Some(pin);
                self.save()?;
                checkpoint("copying");
                let r = &self.routes[i];
                if let Some(tree) = &r.store
                    && let Err(e) = tree.copy(&r.old.data_dir, &stage)
                {
                    if disk::directory(&stage)? == Some(pin) {
                        disk::clean(&stage)?;
                    }
                    return Err(e);
                }
                self.routes[i].copying = None;
                self.routes[i].staged = Some(pin);
                self.save()?;
                checkpoint("store");
            }
            let target = self.routes[i].target()?;
            for lock in ["service.lock", "owner.lock"] {
                locks.acquire(target.join(lock))?;
            }
        }
        if self.phase == Phase::Planned {
            self.advance(Phase::StoresStaged)?;
        }
        for i in 0..self.routes.len() {
            let r = &self.routes[i];
            if let Some(tree) = &r.store
                && r.old.data_dir != r.new.data_dir
            {
                let path = r.target()?;
                if let Err(error) = tree.verify(&path) {
                    // 只清理本作业仍持有的 staging。已切换的目录绝不回收。
                    if path == r.stage_path() && self.phase <= Phase::StoresVerified {
                        locks.verify()?;
                        self.routes[i].copying = self.routes[i].staged.take();
                        self.phase = Phase::Planned;
                        self.save()?;
                        disk::clean(&path)?;
                    }
                    return Err(error);
                }
            }
        }
        if self.phase == Phase::StoresStaged {
            self.advance(Phase::StoresVerified)?;
        }
        Ok(())
    }
    pub(super) fn switch(&mut self, locks: &mut disk::Locks) -> Result<()> {
        for r in &self.routes {
            r.source_valid()?;
            if r.staged.is_some() && r.old.data_dir != r.new.data_dir {
                let path = r.target()?;
                if path != r.new.data_dir {
                    locks.verify()?;
                    checkpoint("before-rename");
                    disk::switch(&path, &r.new.data_dir)?;
                    locks.relocate(&path, &r.new.data_dir);
                    checkpoint("rename");
                }
                ensure!(disk::directory(&r.new.data_dir)? == r.staged);
            }
        }
        if self.phase == Phase::BindingsMigrated {
            self.advance(Phase::StoresSwitched)?;
        }
        Ok(())
    }
}

pub(super) fn preflight(root: &Path, home: &Path) -> Result<()> {
    let mut remaining = fs2::available_space(home)?;
    let mut stack = vec![root.to_owned()];
    while let Some(dir) = stack.pop() {
        for item in disk::entries(&dir)? {
            if disk::is_dir(&item)? {
                stack.push(item);
            } else {
                remaining = remaining
                    .checked_sub(disk::size(&item)?)
                    .context("ENOSPC: insufficient space for Store")?;
            }
        }
    }
    Ok(())
}
