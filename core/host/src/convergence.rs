//! 只识别安装版的旧根。切换不解释旧凭据和任务，也不把归档作为运行目录。
mod archive;
mod offline;

use crate::{Client, ProjectRegistration, StopStrategy, lifecycle};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File, OpenOptions, Permissions},
    io::ErrorKind,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

const REPAIR: &str = "Previous spaces require offline repair. Quit older apps and run areal host converge-spaces before starting the default Host.";

struct Roots {
    default: PathBuf,
    long: PathBuf,
    short: PathBuf,
}

fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn children(path: &Path) -> Result<Vec<PathBuf>> {
    if !exists(path)? {
        return Ok(Vec::new());
    }
    ensure!(
        path.symlink_metadata()?.is_dir() && path.canonicalize()? == path,
        "unsafe archive directory"
    );
    let mut paths = fs::read_dir(path)?
        .map(|e| e.map(|e| e.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    paths.sort();
    Ok(paths)
}

impl Roots {
    fn installed() -> Result<Self> {
        let user = storage::canonical_pending(&env::home_dir().context("home unavailable")?)?;
        let long = user.join(if cfg!(target_os = "macos") {
            "Library/Application Support/AReaL Harness Spaces"
        } else {
            ".local/share/areal-spaces"
        });
        let default = user.join(".areal");
        Ok(Self {
            short: default.join("spaces"),
            default,
            long,
        })
    }

    fn receipt(&self) -> PathBuf {
        self.default.join("spaces-retired.json")
    }

    fn pending(&self) -> Result<bool> {
        if exists(&self.long.join("active.json"))? {
            return Ok(true);
        }
        let homes = children(&self.short)?;
        let catalogs = children(&self.long)?;
        if homes.is_empty() && catalogs.is_empty() {
            return Ok(false);
        }
        let Some(receipt) = storage::read_optional::<Value>(&self.receipt())? else {
            return Ok(true);
        };
        if receipt["version"] != 1
            || receipt["homes"] != json!(homes)
            || receipt["catalogs"] != json!(catalogs)
        {
            return Ok(true);
        }
        for home in homes {
            if !home.symlink_metadata()?.is_dir() || exists(&home.join("host/auth-binding.json"))? {
                return Ok(true);
            }
            let lock = home.join("host.lock").symlink_metadata()?;
            if !lock.is_file()
                || lock.nlink() != 1
                || lock.mode() & 0o777 != 0o400
                || seal_directory(&home)?.symlink_metadata()?.mode() & 0o777 != 0o500
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn retire(&self) -> Result<Value> {
        storage::private_dir(&self.default)?;
        ensure!(
            self.default.canonicalize()? == self.default,
            "unsafe default home"
        );
        let mut locks = Locks::default();
        locks.take(self.default.join("spaces-cutover.lock"), true)?;
        if !self.pending()? {
            return Ok(json!({"status":"ready"}));
        }
        let homes = children(&self.short)?;
        let active = self.long.join("active.json");
        let mut catalogs: Vec<_> = children(&self.long)?
            .into_iter()
            .filter(|p| *p != active)
            .collect();
        // 根只能来自固定位置的直接子目录。损坏指针和清单中的路径绝不成为停机目标。
        for root in [&self.short, &self.long] {
            if exists(root)? {
                storage::check_private_dir(root)?;
            }
        }
        for dir in &catalogs {
            if dir.symlink_metadata()?.is_dir() {
                ensure!(
                    !exists(&dir.join("profile/SingletonLock"))?,
                    "quit previous desktop sessions first"
                );
            }
        }
        if exists(&active)? {
            ensure!(
                active.symlink_metadata()?.is_file() && active.metadata()?.len() <= 256 * 1024,
                "unsafe active pointer"
            );
        }
        let pointer = storage::read_bytes(&active)?;
        let mut seals = Vec::new();
        let mut abandoned = Vec::new();
        for home in homes.iter().chain([&self.default]) {
            storage::check_private_dir(home)?;
            ensure!(home.canonicalize()? == *home, "unsafe Host home");
            let host = home.join("host");
            if exists(&host)? {
                storage::check_private_dir(&host)?;
                ensure!(
                    !exists(&host.join("service-install.json"))?,
                    "uninstall managed service before cutover"
                );
            }
            let offline = offline::candidate(home)?;
            let stopped = if offline { None } else { settle(home).await? };
            let slot = locks.take(home.join("host.lock"), !offline)?;
            if exists(&host)? {
                ensure!(
                    stopped.is_some() || exists(&host.join("service-run.json"))?,
                    "missing Host exit proof"
                );
                if !areal_local_service::inventory::tracked(home)? {
                    locks.take(
                        host.join("lifecycle.lock"),
                        !offline || home != &self.default,
                    )?;
                }
                if !offline {
                    verify_exit(home, stopped)?;
                }
            }
            locks.projects(home)?;
            if offline {
                abandoned.push(offline::verify(home, &self.default)?);
            }
            if home != &self.default {
                seals.push((slot, seal_directory(home)?));
            }
        }
        locks.check()?;
        let (backup, digest) = archive::backup(self, &abandoned)?;
        ensure!(children(&self.short)? == homes, "Host inventory changed");
        locks.check()?;
        for audit in &abandoned {
            locks.check()?;
            offline::retire(audit, &self.default)?;
        }
        // 原锁 inode 留在原处。旧二进制也必须以读写方式打开它，封存后不能再唤醒旧调度器。
        for (slot, directory) in seals {
            // 已打开锁但仍在排队的旧启动者也不能在放锁后发布新一代。
            let publication = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(directory)?;
            publication.set_permissions(Permissions::from_mode(0o500))?;
            publication.sync_all()?;
            let (_, file) = &locks.0[slot];
            file.set_permissions(Permissions::from_mode(0o400))?;
            file.sync_all()?;
        }
        locks.check()?;
        if let Some(bytes) = pointer {
            // 原子移走原指针再比对，竞态下保留迟到的原始字节，不能删除未备份的新选择。
            let archived = self
                .long
                .join(format!(".retired-active-{}", Uuid::new_v4()));
            fs::rename(&active, &archived)?;
            File::open(&self.long)?.sync_all()?;
            ensure!(
                storage::read_bytes(&archived)? == Some(bytes),
                "active pointer changed"
            );
            catalogs.push(archived);
            catalogs.sort();
        }
        ensure!(
            children(&self.long)? == catalogs && children(&self.short)? == homes,
            "inventory changed during cutover"
        );
        locks.check()?;
        storage::write(
            &self.receipt(),
            &json!({"version":1,"homes":homes,"catalogs":catalogs,"backup":backup,"sha256":digest}),
        )?;
        ensure!(!self.pending()?, "inventory changed during cutover");
        Ok(json!({"status":"ready","backup":backup,"sha256":digest}))
    }
}

fn seal_directory(home: &Path) -> Result<PathBuf> {
    let host = home.join("host");
    if exists(&host)? {
        storage::check_private_dir(&host)?;
        Ok(host)
    } else {
        Ok(home.to_owned())
    }
}

pub fn check_installed_home() -> Result<()> {
    check_installed_home_for(&areal_local_service::raw_home()?)
}

fn overridden(key: &str) -> bool {
    env::var_os(key).is_some_and(|value| !value.is_empty())
}

pub(crate) fn check_installed_home_for(target: &Path) -> Result<()> {
    // 托管启动和换代都会显式传入默认目录，只有实际目标不同才构成隔离。
    if overridden("AREAL_CORE_USER_HOME") {
        return Ok(());
    }
    let roots = Roots::installed()?;
    if storage::canonical_pending(target)? == storage::canonical_pending(&roots.default)? {
        ensure!(!roots.pending().context(REPAIR)?, REPAIR);
    }
    Ok(())
}

pub async fn converge_spaces(confirm: bool) -> Result<Value> {
    // 显式切换只允许在未指定隔离目录的环境中执行。
    if [
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
        "AREAL_CORE_USER_HOME",
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
    ]
    .into_iter()
    .any(overridden)
    {
        ensure!(
            !confirm,
            "remove explicit home overrides to repair an installed home"
        );
        return Ok(json!({"status":"isolated"}));
    }
    let roots = Roots::installed()?;
    if !roots.pending()? {
        return Ok(json!({"status":"ready"}));
    }
    if !confirm {
        return Ok(
            json!({"status":"repairRequired","action":"Quit older applications. Run areal host converge-spaces --confirm to stop idle hosts, archive both roots and use the default home without importing credentials or tasks."}),
        );
    }
    roots.retire().await.context("Space cutover incomplete. Keep previous data and check original stop receipts before retrying")
}

async fn settle(home: &Path) -> Result<Option<Value>> {
    ensure!(
        lifecycle::protected_operations(home)?.is_empty(),
        "unresolved lifecycle request"
    );
    if !exists(&home.join("host/auth-binding.json"))? {
        return Ok(None);
    }
    let client =
        tokio::time::timeout(Duration::from_secs(4), Client::connect_at(home.to_owned())).await??;
    let id = client.identity();
    let request = Uuid::new_v4();
    let result = lifecycle::execute(
        home,
        lifecycle::Request {
            command: lifecycle::Command::Settle {
                intent: lifecycle::Intent::StopHost,
                strategy: StopStrategy::IfIdle,
                check_only: false,
                verify_runtime: false,
            },
            profile: None,
            expected: Some((id.host_id.parse()?, id.generation.parse()?)),
            request_id: Some(request),
            update: None,
            timeout: Duration::from_secs(25),
        },
    )
    .await;
    ensure!(
        result["outcome"] == "stopped"
            && result["requestId"] == request.to_string()
            && result["targetHostId"] == id.host_id
            && result["targetGeneration"] == id.generation,
        "stop {request} blocked or UNKNOWN"
    );
    Ok(Some(result["receipt"].clone()))
}

fn verify_exit(home: &Path, stopped: Option<Value>) -> Result<()> {
    let host = home.join("host");
    ensure!(
        !exists(&host.join("auth-binding.json"))?
            && !exists(&host.join("service-install.json"))?
            && lifecycle::protected_operations(home)?.is_empty(),
        "Host changed or operation pending"
    );
    let id: String = storage::read(&host.join("identity.json"))?;
    let stop = crate::service_run::last_stop(home)?.context("missing original stop")?;
    let request = stop["requestId"].as_str().context("missing stop request")?;
    crate::wire::request_id(request)?;
    let generation = stop["generation"]
        .as_str()
        .context("missing Host generation")?;
    let run: Value = storage::read(&host.join("service-run.json"))?;
    let operation: Value = crate::records::read(&crate::wire::operation_path(home, request))?;
    ensure!(
        operation["receipt"] == stop,
        "original stop receipt changed"
    );
    ensure!(
        run["active"] == false
            && run["lastExitKind"] == "clean"
            && run["lastCleanExitHostId"] == id
            && run["lastCleanExitGeneration"] == generation
            && stopped.is_none_or(|s| s == stop)
            && stop["hostId"] == id
            && crate::completed_stop(&stop)
            && crate::server::clean_stop_exit(home, &id, generation, request)
            && crate::offline_service_status(home)?["restartPending"] == false,
        "original stop, clean exit or update status unconfirmed"
    );
    Ok(())
}

#[derive(Default)]
struct Locks(Vec<(PathBuf, File)>);

impl Locks {
    fn take(&mut self, path: PathBuf, create: bool) -> Result<usize> {
        // 不同 Host 可登记同一外置 Store。重复打开会与自身持有的独占锁冲突。
        if let Some((slot, (_, held))) = self
            .0
            .iter()
            .enumerate()
            .find(|(_, (name, _))| name == &path)
        {
            storage::check_lock_identity(held, &path)?;
            return Ok(slot);
        }
        // 中断后可重新独占已封存的只读锁，不恢复写权限。
        let file = if exists(&path)? {
            OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)?
        } else {
            ensure!(create, "missing lifecycle lock");
            storage::open_private(&path, true)?
        };
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
            "unsafe lifecycle lock"
        );
        storage::try_lock_exclusive_handoff(&file).context("lifecycle lock busy")?;
        storage::check_lock_identity(&file, &path)?;
        self.0.push((path, file));
        Ok(self.0.len() - 1)
    }

    fn check(&self) -> Result<()> {
        for (path, file) in &self.0 {
            storage::check_lock_identity(file, path)?;
        }
        Ok(())
    }

    fn projects(&mut self, home: &Path) -> Result<()> {
        let mut data = std::collections::BTreeSet::new();
        for dir in children(&home.join("services"))? {
            storage::check_private_dir(&dir)?;
            self.take(dir.join("start.lock"), false)?;
            let service: areal_protocol::service::Service =
                storage::read(&dir.join("service.json"))?;
            storage::validate_service_directory(
                &service,
                dir.file_name()
                    .and_then(|s| s.to_str())
                    .context("invalid service")?,
            )?;
            let proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json"))?;
            ensure!(
                proof.version == crate::VERSION
                    && proof.identity == service.identity
                    && proof.owner == service.owner
                    && service.state == areal_protocol::service::State::Stopped
                    && proof.cleanup_confirmed,
                "project cleanup unconfirmed"
            );
            offline::check_socket(&dir)?;
            data.insert(service.identity.data_dir);
        }
        for path in crate::records::list(&home.join("host/projects"))? {
            let project: ProjectRegistration = crate::records::read(&path)?;
            ensure!(
                project.data_dir.is_absolute()
                    && storage::canonical_pending(&project.data_dir)? == project.data_dir,
                "project Store path changed"
            );
            if exists(&project.data_dir.join("service-workspace"))? {
                ensure!(
                    data.contains(&project.data_dir),
                    "missing project cleanup evidence"
                );
            }
            data.insert(project.data_dir);
        }
        for root in data {
            for name in ["service.lock", "owner.lock"] {
                let path = root.join(name);
                if exists(&path)? {
                    self.take(path, false)?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
