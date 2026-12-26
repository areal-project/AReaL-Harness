//! 由已完成 ifIdle、仍持有退出栅栏的原进程自行结束。外部控制端绝不向发现文件中的 PID 发信号。
use super::*;
use areal_local_service::inventory;
use std::{fs::File, sync::Weak};

fn matches(item: &Anchor, identity: &crate::HostIdentity) -> bool {
    item.intent == Intent::PrepareInstall
        && item.strategy == StopStrategy::IfIdle
        && item.update.is_none()
        && item.pid == std::process::id()
        && identity.pid == item.pid
        && identity.host_id == item.target_host_id.to_string()
        && identity.generation == item.target_generation.to_string()
}

fn verify(item: &Anchor, lease: &Weak<File>) -> Result<()> {
    let home = &item.home;
    let lock = lease.upgrade().context("original owner exited")?;
    storage::check_lock_identity(&lock, &home.join("host.lock"))?;
    let binding: crate::auth_binding::Binding =
        storage::read(&home.join("host/auth-binding.json"))?;
    let token: String = storage::read(&home.join("host/auth.json"))?;
    let identity = binding.verify(home, &lock, &token)?;
    #[cfg(target_os = "macos")]
    binding.check_executable()?;
    ensure!(matches(item, &identity));
    ensure!(anchor::previous(home, item.request_id)?.as_ref() == Some(item));
    let receipt = crate::service_run::last_stop(home)?.context("missing completed stop")?;
    ensure!(
        receipt["generation"] == identity.generation
            && receipt["hostId"] == identity.host_id
            && receipt["strategy"] == "ifIdle"
            && receipt["requestId"] == item.request_id.to_string()
    );
    Ok(())
}

fn escalate(
    mut check: impl FnMut() -> Result<()>,
    mut signal: impl FnMut(i32),
    mut wait: impl FnMut(Duration),
) -> Result<()> {
    for (delay, sig) in [(5, libc::SIGTERM), (2, libc::SIGKILL)] {
        wait(Duration::from_secs(delay));
        check()?;
        signal(sig);
    }
    Ok(())
}

pub(crate) fn clean_exit(home: &Path, id: &str, identity: &crate::HostIdentity) -> Result<()> {
    if let Ok(request) = Uuid::parse_str(id)
        && let Some(item) = anchor::previous(home, request)?
        && matches(&item, identity)
        && storage::read_optional::<Anchor>(&home.join("host/install-exit.json"))?.as_ref()
            != Some(&item)
    {
        crate::server::lifecycle_v2::recovery::clean_install(home)?;
    }
    Ok(())
}

pub(crate) fn arm(home: &Path, lease: Weak<File>, id: &str, identity: &crate::HostIdentity) {
    let Ok(request) = Uuid::parse_str(id) else {
        return;
    };
    let Ok(Some(item)) = anchor::previous(home, request) else {
        return;
    };
    if !matches(&item, identity) || !std::env::args_os().skip(1).take(2).eq(["host", "run"]) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("install-exit".into())
        .spawn(move || {
            let mut recorded = false;
            let _ = escalate(
                || {
                    verify(&item, &lease)?;
                    if !recorded {
                        let backup =
                            crate::server::lifecycle_v2::recovery::begin(&item.home, "install")?;
                        storage::write(&backup.join("request.json"), &item)?;
                        storage::write(
                            &backup.join("stop.json"),
                            &crate::service_run::last_stop(&item.home)?,
                        )?;
                        storage::write(&item.home.join("host/install-exit.json"), &item)?;
                        recorded = true;
                    }
                    Ok(())
                },
                |signal| {
                    // 仅向当前进程发信号，杜绝 PID 回收后误伤其它进程。
                    unsafe {
                        libc::kill(libc::getpid(), signal);
                    }
                },
                std::thread::sleep,
            );
        });
}

// 强制退出不伪造 cleanExit。原代退出后重新取得全部锁并核实相同的已完成回执。
pub(super) fn released(item: &Anchor) -> Result<()> {
    ensure!(item.intent == Intent::PrepareInstall && item.strategy == StopStrategy::IfIdle);
    let home = &item.home;
    let lock = offline_lock(home)?.context("missing Host lock")?;
    ensure!(&storage::read::<Anchor>(&home.join("host/install-exit.json"))? == item);
    ensure!(anchor::previous(home, item.request_id)?.as_ref() == Some(item));
    let inv = inventory::load(home)?;
    let _held = inv.hold_all(home)?;
    ensure!(inv.completed_stop() == Some(item.request_id.to_string().as_str()));
    ensure!(
        storage::read::<String>(&home.join("host/identity.json"))?
            == item.target_host_id.to_string()
    );
    storage::check_lock_identity(&lock, &home.join("host.lock"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_idle_watchdog_revalidates_before_each_signal() {
        for valid in [0, 1, 2] {
            let mut checks = 0;
            let mut signals = vec![];
            let mut times = vec![];
            let result = escalate(
                || {
                    checks += 1;
                    ensure!(checks <= valid);
                    Ok(())
                },
                |sig| signals.push(sig),
                |d| times.push(d.as_secs()),
            );
            assert_eq!(signals, &[libc::SIGTERM, libc::SIGKILL][..valid]);
            assert_eq!(times, &[5, 2][..checks]);
            assert_eq!(result.is_ok(), valid == 2);
        }
    }
}
