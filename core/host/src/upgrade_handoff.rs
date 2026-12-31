//! 原进程在退出门关闭后才发布选择。只有跨 exec 的锁和匿名管道能把原 apply 带入下一代。
use super::*;
use fs2::FileExt;
use std::{
    fs::File,
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{fs::MetadataExt, process::CommandExt},
    },
    process::Command,
};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(in crate::server) struct Transition {
    original_request_id: String,
    home_id: String,
    host_id: String,
    old_boot_uuid: String,
    channel: String,
    selection_revision: Option<u64>,
    verified_target_digest: String,
    permitted_successor_digest: String,
    one_use_handoff_nonce: Uuid,
    pid: u32,
    managed: bool,
}

fn home_id(home: &Path) -> Result<String> {
    let m = home.symlink_metadata()?;
    ensure!(m.is_dir() && home.canonicalize()? == home);
    Ok(storage::digest(&serde_json::to_vec(&(
        home,
        m.dev(),
        m.ino(),
    ))?))
}
static INHERITED: std::sync::Mutex<Option<std::ffi::OsString>> = std::sync::Mutex::new(None);

/// 在启动线程之前保存一次性交接描述符，防止后续子进程重复接管。
///
/// # Safety
/// 调用期间不得有其他线程读取或修改进程环境。
pub unsafe fn capture_upgrade_handoff() {
    if let Some(pair) = std::env::var_os(crate::service_run::CONTROLLED_UPDATE) {
        unsafe { std::env::remove_var(crate::service_run::CONTROLLED_UPDATE) };
        *INHERITED.lock().unwrap() = Some(pair);
    }
}

pub(crate) fn controlled_start() -> bool {
    INHERITED.lock().unwrap().is_some()
}

impl Target {
    fn selection(&self) -> (&str, &str) {
        self.staged.as_ref().map_or_else(
            || {
                (
                    crate::staged_runtime::default_channel(&self.version),
                    self.manifest_digest.as_str(),
                )
            },
            |s| s.selection(),
        )
    }
}
// 只有 exec 后才能以本进程的编译版本验证旧代提供的目标能力。
fn successor_reader(reader: u64) -> Result<u64> {
    let compiled = u64::from(areal_engine::state_version());
    ensure!(reader == compiled, "successor stateVersion mismatch");
    Ok(compiled)
}

impl Transition {
    pub(super) fn prepare(host: &Host, id: &str, target: &Target, managed: bool) -> Result<Self> {
        host.hold_exit()?;
        let lock = host.recovery.lease.upgrade().context("Host lease lost")?;
        storage::check_lock_identity(&lock, &host.home.join("host.lock"))?;
        let offline = target
            .reader_version()
            .and_then(|v| host.check_stores(v, true))
            .map_err(store_error)?;
        let (channel, digest) = target.selection();
        let permitted_successor_digest = storage::file_digest(&target.executable())?;
        let selection_revision = target
            .staged
            .as_ref()
            .map(|_| {
                crate::staged_runtime::commit_upgrade(&host.home, channel, &target.version, digest)
            })
            .transpose()?;
        host.stop_admission.fences.borrow_mut().extend(offline);
        Ok(Self {
            original_request_id: id.into(),
            home_id: home_id(&host.home)?,
            host_id: host.identity.host_id.clone(),
            old_boot_uuid: host.identity.generation.clone(),
            channel: channel.into(),
            selection_revision,
            verified_target_digest: digest.into(),
            permitted_successor_digest,
            one_use_handoff_nonce: Uuid::new_v4(),
            pid: std::process::id(),
            managed,
        })
    }
    fn check(
        &self,
        home: &Path,
        target: &Target,
        executable: &Path,
        version: &str,
        managed: bool,
    ) -> Result<u64> {
        ensure!(
            self.pid == std::process::id()
                && self.managed == managed
                && self.home_id == home_id(home)?
                && self.host_id == storage::read::<String>(&home.join("host/identity.json"))?
                && self.selection_revision.is_some() == target.staged.is_some()
                && target.selection() == (&self.channel, &self.verified_target_digest)
                && target.version == version
                && executable == target.executable()
                && self.permitted_successor_digest == storage::file_digest(executable)?,
            "wrong upgrade successor"
        );
        if let Some(revision) = self.selection_revision {
            ensure!(revision > 0);
            crate::staged_runtime::check_selection(
                home,
                &self.channel,
                version,
                &self.verified_target_digest,
                revision,
            )?;
        }
        target.reader_version()
    }
    pub(super) fn exec(&self, home: &Path, target: &Target, lock: &File) -> Result<()> {
        self.check(
            home,
            target,
            &target.executable(),
            &target.version,
            self.managed,
        )?;
        let mut cmd = Command::new(target.executable());
        #[cfg(test)]
        let use_test_entry = std::env::var_os("AREAL_TEST_STAGED_HOST_ENTRY").as_deref()
            == Some(std::ffi::OsStr::new("1"));
        #[cfg(not(test))]
        let use_test_entry = false;
        if use_test_entry {
            cmd.args([
                "--exact",
                "staged_runtime::tests::c2_host_entry",
                "--ignored",
                "--nocapture",
            ])
            .env_remove("AREAL_TEST_PINNED_OLD_VERSION");
        } else {
            cmd.args(["host", "run"]);
        }
        cmd.env(crate::service_run::AUTOMATIC_START, "1")
            .env_remove("AREAL_STAGED_RUNTIME_CACHE")
            .env("AREAL_HARNESS_HOME", home)
            .env("AREAL_HARNESS_SERVICE_HOME", home);
        if self.managed {
            cmd.arg("--managed");
        }
        exec_inheriting(cmd, home, lock, self.one_use_handoff_nonce)
    }
    pub(super) fn consume(
        &self,
        host: &Host,
        op: &mut Operation,
        target: &Target,
        exe: &Path,
    ) -> Result<()> {
        let reader = self.check(
            &host.home,
            target,
            exe,
            &host.identity.executable_version,
            host.stop_admission.managed,
        )?;
        let reader = successor_reader(reader)?;
        let current = host
            .read_operation(&self.original_request_id)?
            .context("missing original apply")?;
        ensure!(
            current.digest == op.digest
                && current.receipt == op.receipt
                && current.evidence == op.evidence,
            "original apply changed"
        );
        ensure!(
            Uuid::parse_str(&host.identity.generation)? != Uuid::parse_str(&self.old_boot_uuid)?
                && host.identity.host_id == self.host_id
                && op.receipt["generation"] == self.old_boot_uuid
                && op.receipt["requestId"] == self.original_request_id
                && op.receipt["state"] == "acceptedPending"
                && op.evidence["upgradeTransition"] == json!(self)
                && host.identity.executable_digest.as_ref()
                    == Some(&self.permitted_successor_digest),
            "stale upgrade transition"
        );
        // exec 只继承 Host 锁。重新取得项目锁，持有至完成回执落盘。
        let _projects = host
            .inventory()?
            .context("missing inventory")?
            .hold_all(&host.home)?;
        let _offline = host.check_stores(reader, true)?;
        // 原操作的同一次原子替换同时撤销 nonce、提交新代和回执，崩溃后不靠版本补认。
        op.evidence
            .as_object_mut()
            .context("missing transition")?
            .remove("upgradeTransition");
        op.evidence["successorBootUUID"] = json!(host.identity.generation);
        op.receipt["state"] = json!("completed");
        host.write_operation(&self.original_request_id, op)
    }
}
fn exec_inheriting(mut cmd: Command, home: &Path, lock: &File, nonce: Uuid) -> Result<()> {
    storage::check_lock_identity(lock, &home.join("host.lock"))?;
    let (reader, mut writer) = std::io::pipe()?;
    writer.write_all(nonce.as_bytes())?;
    drop(writer);
    let fds = [lock.as_raw_fd(), reader.as_raw_fd()];
    cmd.env(
        crate::service_run::CONTROLLED_UPDATE,
        format!("{},{}", fds[0], fds[1]),
    );
    // exec 失败时必须恢复 CLOEXEC。管道只交给已验证的后继，不把凭据放入环境或 argv。
    unsafe {
        cmd.pre_exec(move || {
            for fd in fds {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let error = cmd.exec();
    for fd in fds {
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0,
            "restore close-on-exec"
        );
    }
    Err(error.into())
}

fn take_fds(home: &Path, pair: &str) -> Result<(File, Uuid)> {
    let (a, b) = pair
        .split_once(',')
        .context("missing upgrade descriptors")?;
    let (a, b) = (a.parse::<i32>()?, b.parse::<i32>()?);
    ensure!(a > 2 && b > 2 && a != b);
    for fd in [a, b] {
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_GETFD) } == 0
                && unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0,
            "invalid inherited descriptor"
        );
    }
    // 仅接管 exec 留下且未被新运行时分配的描述符，先恢复派生隔离。
    let (lock, mut reader) = unsafe { (File::from_raw_fd(a), File::from_raw_fd(b)) };
    storage::check_lock_identity(&lock, &home.join("host.lock"))?;
    let independent = storage::open_private(&home.join("host.lock"), false)?;
    ensure!(
        independent
            .try_lock_exclusive()
            .is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock),
        "missing inherited exclusion"
    );
    lock.try_lock_exclusive()?;
    use std::os::unix::fs::FileTypeExt;
    ensure!(
        reader.metadata()?.file_type().is_fifo()
            && unsafe { libc::fcntl(b, libc::F_SETFL, libc::O_NONBLOCK) } == 0
    );
    let mut bytes = [0; 16];
    reader.read_exact(&mut bytes)?;
    ensure!(reader.read(&mut [0])? == 0);
    Ok((lock, Uuid::from_bytes(bytes)))
}
pub(in crate::server) fn inherit(home: &Path, managed: bool) -> Result<Option<(File, Transition)>> {
    let Some(pair) = INHERITED.lock().unwrap().take() else {
        return Ok(None);
    };
    let (lock, nonce) = take_fds(home, pair.to_str().context("invalid upgrade descriptors")?)?;
    let p = pending(home)?.context("missing upgrade")?;
    let id = p.apply_request_id.context("missing apply")?;
    let op: Operation = crate::records::read(&wire::operation_path(home, &id))?;
    let transition: Transition = serde_json::from_value(op.evidence["upgradeTransition"].clone())?;
    let target: Target = serde_json::from_value(op.evidence["target"].clone())?;
    let prepared: Operation =
        crate::records::read(&wire::operation_path(home, &p.prepare_request_id))?;
    ensure!(
        transition.one_use_handoff_nonce == nonce
            && transition.original_request_id == id
            && op.receipt["state"] == "acceptedPending"
            && op.evidence["stopDispatch"] == "started"
            && transition.old_boot_uuid == op.receipt["generation"]
            && transition.host_id == op.receipt["hostId"]
            && is_valid_update_receipt(&op, &id, "apply")
            && is_valid_update_receipt(&prepared, &p.prepare_request_id, "prepare")
            && prepared.receipt["state"] == "prepared"
            && prepared.evidence["target"] == op.evidence["target"]
            && ["hostId", "generation", "targetVersion"]
                .iter()
                .all(|k| prepared.receipt[*k] == op.receipt[*k])
            && op.receipt["targetVersion"] == target.version,
        "invalid upgrade transition"
    );
    let reader = transition.check(
        home,
        &target,
        &std::env::current_exe()?.canonicalize()?,
        env!("CARGO_PKG_VERSION"),
        managed,
    )?;
    successor_reader(reader)?;
    let stop_id = op.receipt["stopRequestId"]
        .as_str()
        .context("missing stop")?;
    let stop: Operation = crate::records::read(&wire::operation_path(home, stop_id))?;
    ensure!(
        matching_stop(&op, &stop, stop_id)
            && super::super::completed_stop(&stop.receipt)
            && super::super::clean_stop_exit(
                home,
                &transition.host_id,
                &transition.old_boot_uuid,
                stop_id
            )
    );
    crate::service_run::ServiceRun::verify_controlled_exit(home, &stop.receipt)?;
    if let Some(staged) = target.staged {
        ensure!(!managed && crate::ServiceInstallation::status(home)?["installed"] == false);
        staged.activate(home)?;
    }
    Ok(Some((lock, transition)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{server::schedules, service_run::ServiceRun};
    use std::{fs, sync::Arc, time::Instant};

    const ENTRY: &str = "server::updates::handoff::tests::exec_peer";
    fn peer(exe: &Path, root: &Path, case: &str) -> Command {
        let mut cmd = Command::new(exe);
        cmd.env_clear()
            .env("HOME", root)
            .env("CASE", case)
            .env("AREAL_HARNESS_HOME", root.join("home"))
            .env("AREAL_HARNESS_SERVICE_HOME", root.join("home"))
            .args(["--exact", ENTRY, "--ignored", "--nocapture"]);
        cmd
    }
    #[test]
    #[ignore = "internal subprocess entry"]
    fn exec_peer() -> Result<()> {
        let root = PathBuf::from(std::env::var_os("HOME").unwrap());
        let home = root.join("home");
        let case = std::env::var("CASE")?;
        let managed = case == "error" || case.starts_with("managed-");
        if std::env::var_os(crate::service_run::CONTROLLED_UPDATE).is_some() {
            // 独立 exec 对端只运行这一条用例，未启动异步运行时。
            unsafe { capture_upgrade_handoff() };
            assert!(controlled_start());
            storage::write(&root.join("after-exec"), &std::process::id())?;
            let deadline = Instant::now() + Duration::from_secs(20);
            while !root.join("resume").exists() {
                ensure!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
            if case == "crash" {
                std::process::exit(0)
            }
            if case == "managed-inflated" {
                assert!(
                    inherit(&home, managed)
                        .unwrap_err()
                        .to_string()
                        .contains("stateVersion")
                );
                return Ok(());
            }
            if matches!(case.as_str(), "nonce" | "rollback" | "revoked" | "missing") {
                assert!(inherit(&home, false).is_err());
                return Ok(());
            }
            let (lock, transition) = inherit(&home, managed)?.unwrap();
            let publication = crate::publication::Publication::new(&home, &lock)?;
            assert!(ServiceRun::prepare(&home, managed, &publication, true, None)?.is_some());
            if case == "managed-crash" {
                std::process::exit(0);
            }
            assert!(std::env::var_os(crate::service_run::CONTROLLED_UPDATE).is_none());
            assert_eq!(
                unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_GETFD) },
                libc::FD_CLOEXEC
            );
            let mut host = schedules::tests::fixture(&root);
            host.stop_admission.managed = managed;
            host.identity.host_id = transition.host_id.clone();
            host.identity.executable_version = env!("CARGO_PKG_VERSION").into();
            host.identity.executable_digest =
                Some(storage::file_digest(&std::env::current_exe()?)?);
            let mut op = host.receipt("apply")?.unwrap();
            let target: Target = serde_json::from_value(op.evidence["target"].clone())?;
            let exe = target.executable();
            host.settle_update_start(None)?;
            assert_eq!(
                host.receipt("apply")?.unwrap().receipt["state"],
                "acceptedPending"
            );
            assert!(areal_local_service::inventory::load(&home)?.latched());
            // exec 后旧代项目锁已经释放，后继必须在原回执提交前重新验证。
            host.slots.borrow_mut().clear();
            let state = home.join("instances/offline/state");
            fs::create_dir_all(&state)?;
            fs::write(state.join("owner.lock"), [])?;
            let session = state.join("late.json");
            let version = areal_engine::state_version();
            storage::write(&session, &json!({"version":version+1}))?;
            let err = host.settle_update_start(Some(&transition)).unwrap_err();
            assert!(err.to_string().contains("project session version"), "{err}");
            assert_eq!(
                host.receipt("apply")?.unwrap().receipt["state"],
                "acceptedPending"
            );
            assert!(areal_local_service::inventory::load(&home)?.latched());
            storage::write(&session, &json!({"version":version}))?;
            host.settle_update_start(Some(&transition))?;
            assert!(!areal_local_service::inventory::load(&home)?.latched());
            assert!(transition.consume(&host, &mut op, &target, &exe).is_err());
            op = host.receipt("apply")?.unwrap();
            assert!(transition.consume(&host, &mut op, &target, &exe).is_err());
            assert_eq!(op.evidence["successorBootUUID"], host.identity.generation);
            assert_ne!(host.identity.generation, transition.old_boot_uuid);
            assert!(op.evidence.get("upgradeTransition").is_none());
            return Ok(());
        }
        let mut host = schedules::tests::fixture(&root);
        host.slots.borrow_mut().clear();
        let lock = Arc::new(storage::open_private(&home.join("host.lock"), true)?);
        lock.try_lock_exclusive()?;
        host.recovery.lease = Arc::downgrade(&lock);
        storage::write(&home.join("host/identity.json"), &host.identity.host_id)?;
        let publication = crate::publication::Publication::new(&home, &lock)?;
        ServiceRun::prepare(&home, managed, &publication, false, None)?;
        let target: Target = storage::read(&root.join("target"))?;
        let stop = json!({"version":VERSION,"requestId":"stop","hostId":host.identity.host_id,
            "generation":host.identity.generation,"state":"completed","strategy":"cancel","projects":[]});
        storage::write(&home.join("host/stop.json"), &stop)?;
        host.write_operation(
            "stop",
            &Operation {
                digest: "fixture".into(),
                receipt: stop.clone(),
                evidence: json!({}),
            },
        )?;
        *host.stop.borrow_mut() = Some(stop);
        host.record_clean_stop_exit()?;
        ServiceRun::finish(
            &publication,
            &home,
            &host.identity.host_id,
            &host.identity.generation,
        )?;
        areal_local_service::inventory::initialize(&home, &[])?;
        for (id, state, dispatch) in [
            ("prepare", "prepared", "notStarted"),
            ("apply", "acceptedPending", "started"),
        ] {
            host.write_operation(id,&Operation{digest:"fixture".into(),
                receipt:json!({"version":VERSION,"method":"host.update","requestId":id,"action":id,"state":state,
                "hostId":host.identity.host_id,"generation":host.identity.generation,"targetVersion":target.version,"stopRequestId":"stop"}),
                evidence:json!({"stopDispatch":dispatch,"target":target})})?;
        }
        storage::write(
            &home.join("host/update.json"),
            &Pending {
                prepare_request_id: "prepare".into(),
                apply_request_id: Some("apply".into()),
            },
        )?;
        if case == "committed" {
            let selector = home.join("runtime-selector.json");
            let before = fs::read(&selector).ok();
            let state = home.join("projects/inactive/state");
            fs::create_dir_all(&state)?;
            let session = state.join("late.json");
            let version = areal_engine::state_version();
            storage::write(&session, &json!({"version":version}))?;
            let err = Transition::prepare(&host, "apply", &target, managed).unwrap_err();
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "storageMissing"
            );
            assert_eq!(fs::read(&selector).ok(), before);
            fs::write(state.join("owner.lock"), [])?;
            storage::write(&session, &json!({"version":version+1}))?;
            let err = Transition::prepare(&host, "apply", &target, managed).unwrap_err();
            assert!(err.to_string().contains("project session version"), "{err}");
            assert_eq!(fs::read(&selector).ok(), before);
            storage::write(&session, &json!({"version":version-1}))?;
        }
        let transition = Transition::prepare(&host, "apply", &target, managed)?;
        if case == "committed" {
            std::process::exit(0)
        }
        let mut op = host.receipt("apply")?.unwrap();
        op.evidence["upgradeTransition"] = json!(transition);
        host.write_operation("apply", &op)?;
        if case == "managed-inflated" {
            // 模拟旧代已准入的安装包，分别验证后继的回执提交与描述符继承。
            host.stop_admission.fences.borrow_mut().clear();
            host.stop_admission.managed = managed;
            host.identity.generation = Uuid::new_v4().to_string();
            host.identity.executable_version = target.version.clone();
            host.identity.executable_digest = Some(transition.permitted_successor_digest.clone());
            let state = home.join("state");
            fs::create_dir(&state)?;
            fs::write(state.join("owner.lock"), [])?;
            storage::write(
                &state.join("new.json"),
                &json!({"version":areal_engine::state_version()+1}),
            )?;
            let err = transition
                .consume(&host, &mut op, &target, &target.executable())
                .unwrap_err();
            assert!(err.to_string().contains("stateVersion"), "{err}");
            assert_eq!(
                host.receipt("apply")?.unwrap().receipt["state"],
                "acceptedPending"
            );
        }
        if case == "error" {
            assert!(
                exec_inheriting(
                    Command::new(root.join("absent")),
                    &home,
                    &lock,
                    transition.one_use_handoff_nonce
                )
                .is_err()
            );
            assert_eq!(
                unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_GETFD) },
                libc::FD_CLOEXEC
            );
            return Ok(());
        }
        let nonce = if case == "nonce" {
            Uuid::new_v4()
        } else {
            transition.one_use_handoff_nonce
        };
        exec_inheriting(
            peer(&target.executable(), &root, &case),
            &home,
            &lock,
            nonce,
        )
    }

    fn managed_peer(base: &Path, case: &str) -> Result<()> {
        let bundle = base.join("cli");
        super::super::tests::write_target_bundle(&bundle);
        let entry = bundle.join("bin/areal");
        fs::copy(std::env::current_exe()?, &entry)?;
        let path = bundle.join("manifest.json");
        let mut manifest: Value = serde_json::from_slice(&fs::read(&path)?)?;
        let version = env!("CARGO_PKG_VERSION");
        manifest["productVersion"] = json!(format!("areal {version}"));
        manifest["stateVersion"] =
            json!(areal_engine::state_version() + if case == "managed-inflated" { 2 } else { 0 });
        manifest["files"]["bin/areal"] = json!(storage::file_digest(&entry)?);
        storage::write(&path, &manifest)?;
        storage::write(
            &base.join("target"),
            &Target {
                installation: bundle.clone(),
                entry,
                bundle,
                version: version.into(),
                manifest_digest: storage::file_digest(&path)?,
                homebrew: true,
                staged: None,
            },
        )?;
        fs::write(base.join("resume"), [])?;
        let mut child = peer(&std::env::current_exe()?, base, case).spawn()?;
        let status = child.wait()?;
        ensure!(status.success(), "managed peer failed: {case}: {status}");
        assert_eq!(storage::read::<u32>(&base.join("after-exec"))?, child.id());
        Ok(())
    }

    #[test]
    fn successor_rejects_inflated_reader() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        managed_peer(&tmp.path().canonicalize()?, "managed-inflated")
    }

    #[test]
    fn managed_crash_after_prepare_keeps_cold_restart_latched() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let home = base.join("home");
        managed_peer(&base, "managed-crash")?;
        let lock = storage::open_private(&home.join("host.lock"), false)?;
        lock.try_lock_exclusive()?;
        let publication = crate::publication::Publication::new(&home, &lock)?;
        let op: Operation = crate::records::read(&wire::operation_path(&home, "apply"))?;
        assert_eq!(op.receipt["state"], "acceptedPending");
        assert!(op.evidence["upgradeTransition"].is_object());
        assert!(areal_local_service::inventory::load(&home)?.latched());
        assert!(ServiceRun::prepare(&home, true, &publication, false, None)?.is_none());
        assert!(!home.join("runtime-selector.json").exists());
        Ok(())
    }

    #[test]
    fn non_staged_exec_preserves_cold_runtime_selection() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let home = base.join("home");
        storage::private_dir(&home)?;
        let staged = crate::staged_runtime::fixture_upgrade(&home);
        let (channel, digest) = staged.selection();
        crate::staged_runtime::commit_upgrade(&home, channel, "1.2.3", digest)?;
        let path = home.join("runtime-selector.json");
        let before = fs::read(&path)?;
        managed_peer(&base, "managed-success")?;
        assert_eq!(fs::read(&path)?, before);
        crate::staged_runtime::check_cold_fixture(&home, &staged)?;
        Ok(())
    }

    #[test]
    fn same_pid_exec_exclusion_one_use_and_crash_windows() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let home = base.join("home");
        storage::private_dir(&home)?;
        let staged = crate::staged_runtime::executable_fixture(&home)?;
        let entry = staged.executable();
        let bundle = entry.ancestors().nth(2).unwrap().to_owned();
        let target = Target {
            installation: bundle.clone(),
            entry,
            bundle,
            version: env!("CARGO_PKG_VERSION").into(),
            manifest_digest: String::new(),
            homebrew: false,
            staged: Some(staged),
        };
        storage::write(&base.join("target"), &target)?;
        let (channel, digest) = target.selection();
        let cache = home.join("runtime").join(channel);
        let revoked = cache.join("revoked").join(digest);
        storage::private_dir(revoked.parent().unwrap())?;
        let signature = cache.join(digest).join("manifest.sig");
        let saved = base.join("saved-signature");
        for case in [
            "committed",
            "revoked",
            "missing",
            "error",
            "crash",
            "rollback",
            "nonce",
            "success",
        ] {
            let mut child = peer(&std::env::current_exe()?, &base, case).spawn()?;
            if !matches!(case, "committed" | "error") {
                let deadline = Instant::now() + Duration::from_secs(60);
                while !base.join("after-exec").exists() {
                    ensure!(Instant::now() < deadline, "timed out before exec: {case}");
                    if let Some(status) = child.try_wait()? {
                        anyhow::bail!("failed before exec: {case}: {status}");
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert_eq!(storage::read::<u32>(&base.join("after-exec"))?, child.id());
                let contender = storage::open_private(&home.join("host.lock"), false)?;
                assert_eq!(
                    contender.try_lock_exclusive().unwrap_err().kind(),
                    std::io::ErrorKind::WouldBlock
                );
                if case == "rollback" {
                    let path = home.join("runtime-selector.json");
                    let mut selector: Value = storage::read(&path)?;
                    selector["selection_revision"] = json!(0);
                    storage::write(&path, &selector)?;
                }
                // 后继已经替换进程映像，但还未接管锁或确认原停机。
                if case == "revoked" {
                    fs::write(&revoked, [])?;
                } else if case == "missing" {
                    fs::rename(&signature, &saved)?;
                }
                fs::write(base.join("resume"), [])?;
            }
            let status = child.wait()?;
            ensure!(status.success(), "exec peer failed: {case}: {status}");
            if case == "revoked" {
                fs::remove_file(&revoked)?;
            } else if case == "missing" {
                fs::rename(&saved, &signature)?;
            }
            if matches!(
                case,
                "error" | "revoked" | "missing" | "crash" | "committed"
            ) {
                let inventory = areal_local_service::inventory::load(&home)?;
                assert!(inventory.latched());
                assert_eq!(inventory.completed_stop(), Some("stop"));
            }
            let op: Operation = crate::records::read(&wire::operation_path(&home, "apply"))?;
            assert_eq!(
                op.receipt["state"],
                if case == "success" {
                    "completed"
                } else {
                    "acceptedPending"
                }
            );
            assert!(home.join("runtime-selector.json").exists());
            for name in ["after-exec", "resume"] {
                if base.join(name).exists() {
                    fs::remove_file(base.join(name))?;
                }
            }
            fs::remove_dir_all(home.join("host"))?;
            for name in ["host.lock", "inventory-head.json", "runtime-selector.json"] {
                fs::remove_file(home.join(name))?;
            }
        }
        Ok(())
    }
}
