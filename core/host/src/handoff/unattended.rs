use super::*;

pub(crate) fn register_snapshot(
    home: &Path,
    identity: &HostIdentity,
    id: &str,
    strategy: StopStrategy,
) -> Result<()> {
    let snapshot = Snapshot::read(home, id)?;
    ensure!(
        !crate::server::updates::compare_versions(&snapshot.version, &identity.executable_version)?
            .is_lt(),
        "DESKTOP_HANDOFF_DOWNGRADE"
    );
    let observed = target(identity)?;
    let _guard = lock(home)?;
    check_disk_target(home, &observed)?;
    let mut ledger = load(home)?;
    ensure!(
        snapshot::latest_snapshot(home)?.as_ref() == Some(&snapshot),
        "DESKTOP_HANDOFF_CHANGED"
    );
    if let Some(active) = &ledger.active {
        ensure!(active.failure.is_none(), "DESKTOP_HANDOFF_CHANGED");
        if active.original() == observed
            && active.snapshot.as_ref() == Some(&snapshot)
            && (active.strategy == strategy || strategy == StopStrategy::IfIdle)
        {
            return Ok(());
        }
        ensure!(
            active.original() == observed
                && active.phase == Phase::WaitingForIdle
                && active.stop_request_id.is_none()
                && active
                    .snapshot
                    .as_ref()
                    .is_some_and(|s| s.sequence < snapshot.sequence
                        || (active.snapshot.as_ref() == Some(&snapshot)
                            && strategy == StopStrategy::Cancel)),
            "DESKTOP_HANDOFF_CHANGED"
        );
    }
    if ledger
        .current
        .as_ref()
        .is_some_and(|s| s.backend == snapshot.backend && s.digest == snapshot.digest)
    {
        ledger.active = None;
        ledger.intent = Intent::Attach;
        return save(home, &ledger);
    }
    ledger.intent = Intent::Upgrade;
    ledger.stopped = None;
    ledger.active = Some(Active {
        request_id: Uuid::new_v4(),
        original_host_id: observed.host_id,
        original_generation: observed.generation,
        strategy,
        stop_request_id: None,
        target_digest: snapshot.digest.clone(),
        target_identity: snapshot.backend.clone(),
        snapshot: Some(snapshot),
        phase: Phase::WaitingForIdle,
        successor: None,
        starts: 0,
        failure: None,
    });
    save(home, &ledger)
}
pub(crate) fn reserves_release(home: &Path) -> Result<bool> {
    Ok(
        storage::read_optional::<Value>(&home.join("host/desktop-upgrade.json"))?
            .is_some_and(|v| v["active"]["snapshot"].is_object()),
    )
}
pub(crate) fn frozen_stop(home: &Path) -> Result<Option<Uuid>> {
    if !reserves_release(home)? {
        return Ok(None);
    }
    Ok(load(home)?.active.and_then(|a| a.stop_request_id))
}
fn clean(home: &Path, a: &Active) -> Result<bool> {
    let Some(receipt) = stop_pointer(home)? else {
        return Ok(false);
    };
    let run: Value = storage::read(&home.join("host/service-run.json"))?;
    Ok(receipt.get("strategy").is_some()
        && receipt.get("requestId") == a.stop_request_id.map(|id| json!(id)).as_ref()
        && receipt_state(&receipt, a)? == "completed"
        && receipt["localRelay"]["state"] == "completed"
        && run["lastCleanExitHostId"] == a.original_host_id.to_string()
        && run["lastCleanExitGeneration"] == a.original_generation.to_string())
}
fn exec(home: &Path, s: &Snapshot, managed: bool) -> std::io::Error {
    crate::service_run::exec_host(&s.exe(home), home, managed)
}
fn fail(home: &Path, ledger: &Ledger, reason: &str) -> Result<()> {
    let _guard = lock(home)?;
    let mut next = load(home)?;
    ensure!(&next == ledger, "DESKTOP_HANDOFF_CHANGED");
    next.active
        .as_mut()
        .context("missing original handoff")?
        .failure = Some(reason.chars().take(256).collect());
    save(home, &next)
}
fn start(home: &Path, ledger: &Ledger, managed: bool, at_entry: bool) -> Result<bool> {
    let a = ledger.active.as_ref().context("missing active handoff")?;
    let s = a.snapshot.as_ref().context("missing target snapshot")?;
    if a.failure.is_some() {
        return Ok(false);
    }
    ensure!(clean(home, a)?, "incomplete original clean exit proof");
    if !at_entry {
        ensure!(
            storage::read::<Value>(&home.join("host/service-run.json"))?["active"] == false,
            "original Host still active"
        );
    }
    if a.starts >= 3 {
        fail(home, ledger, "target startup attempts exhausted")?;
        return Ok(false);
    }
    if let Err(error) = s.verify(home) {
        fail(home, ledger, &error.to_string())?;
        return Ok(false);
    }
    let next = {
        let _guard = lock(home)?;
        let mut next = load(home)?;
        ensure!(&next == ledger, "DESKTOP_HANDOFF_CHANGED");
        let active = next.active.as_mut().unwrap();
        active.phase = Phase::Starting;
        active.starts += 1;
        crate::service_run::ServiceRun::acknowledge_controlled_stop(
            home,
            &a.stop_request_id
                .context("missing original stop")?
                .to_string(),
        )?;
        save(home, &next)?;
        next
    };
    if at_entry && std::env::current_exe()?.canonicalize()? == s.exe(home) {
        return Ok(true);
    }
    let error = exec(home, s, managed);
    fail(home, &next, &format!("controlled exec failed: {error}"))?;
    Ok(false)
}
pub(crate) fn finish_stop(home: &Path, identity: &HostIdentity, managed: bool) -> Result<()> {
    if !reserves_release(home)? {
        return Ok(());
    }
    let ledger = load(home)?;
    if let Some(a) = &ledger.active
        && a.snapshot.is_some()
        && a.phase == Phase::Stopping
        && a.original() == target(identity)?
        && clean(home, a)?
    {
        start(home, &ledger, managed, false)?;
    }
    Ok(())
}
/// 所有启动者已取得 host.lock。账本锁只 try_lock，绝不持有它等待 host.lock。
pub(crate) fn startup_target(home: &Path, managed: bool) -> Result<bool> {
    let phase2 = storage::read_optional::<Value>(&home.join("host/desktop-upgrade.json"))?;
    if !phase2.is_some_and(|v| v["current"].is_object() || v["active"]["snapshot"].is_object()) {
        let exe = std::env::current_exe()?.canonicalize()?;
        if snapshot::app_of(&exe).is_some() {
            if let Some(s) = Snapshot::current(home, &exe)? {
                s.verify(home)?;
            } else {
                let published = snapshot::publish(home, &exe)?;
                return Err(exec(home, &published, managed).into());
            }
        }
        return Ok(true);
    }
    let ledger = load(home)?;
    if let Some(a) = &ledger.active
        && a.snapshot.is_some()
        && a.phase != Phase::WaitingForIdle
    {
        if a.failure.is_some() {
            return Ok(false);
        }
        if !clean(home, a).unwrap_or(false) {
            if a.phase == Phase::Starting {
                fail(
                    home,
                    &ledger,
                    "original clean exit proof unavailable at successor startup",
                )?;
            }
            return Ok(false);
        }
        return start(home, &ledger, managed, true);
    }
    if let Some(s) = ledger.current {
        if s.verify(home).is_err() {
            return Ok(false);
        }
        if std::env::current_exe()?.canonicalize()? != s.exe(home) {
            eprintln!(
                "committed desktop snapshot launch failed: {}",
                exec(home, &s, managed)
            );
            return Ok(false);
        }
    }
    Ok(true)
}
pub(crate) fn mark_started(home: &Path, identity: &HostIdentity) -> Result<()> {
    let Some(s) = Snapshot::current(home, &std::env::current_exe()?.canonicalize()?)? else {
        return Ok(());
    };
    let _guard = lock(home)?;
    let mut l = load(home)?;
    if let Some(a) = l.active.as_mut()
        && a.phase == Phase::WaitingForIdle
        && a.stop_request_id.is_none()
        && a.original_generation.to_string() != identity.generation
    {
        // 旧代在派发前意外退出；新代另立等待操作，不能沿用原 handoffId 更换其原主体。
        ensure!(
            a.original_host_id.to_string() == identity.host_id && l.current.as_ref() == Some(&s),
            "HOST_IDENTITY_CHANGED"
        );
        a.request_id = Uuid::new_v4();
        a.original_generation = identity.generation.parse()?;
        return save(home, &l);
    }
    if l.active.as_ref().is_none_or(|a| a.snapshot.is_none()) && l.current.as_ref() != Some(&s) {
        ensure!(
            identity.executable_digest.as_ref() == Some(&s.digest),
            "snapshot executable mismatch"
        );
        l.current = Some(s);
        save(home, &l)?;
    }
    Ok(())
}

pub(crate) enum Step {
    Idle,
    Check(Active),
    Reconcile(Uuid),
    Settle(Active),
}
pub(crate) fn next(home: &Path, identity: &HostIdentity) -> Result<Step> {
    if !reserves_release(home)? {
        return Ok(Step::Idle);
    }
    let ledger = load(home)?;
    let Some(mut a) = ledger.active.clone() else {
        return Ok(Step::Idle);
    };
    if a.failure.is_some() {
        return Ok(Step::Idle);
    }
    let observed = target(identity)?;
    match a.phase {
        Phase::WaitingForIdle if a.original() == observed => Ok(Step::Check(a)),
        Phase::Stopping if a.original() == observed => {
            let id = a.stop_request_id.context("missing original stop ID")?;
            let r = original_disk(home, id)?;
            if let Some(r) = &r
                && receipt_state(r, &a)? == "blocked"
                && crate::handoff::retryable_idle_refusal(r)
            {
                a.stop_request_id = None;
                a.phase = Phase::WaitingForIdle;
                replace(home, &ledger, Some(a), Some(&observed))?;
                return Ok(Step::Check(
                    load(home)?.active.context("missing waiting target")?,
                ));
            }
            Ok(Step::Reconcile(id))
        }
        Phase::Starting
            if a.original_host_id == observed.host_id
                && a.original_generation != observed.generation
                && identity.executable_digest.as_ref() == Some(&a.target_digest) =>
        {
            Ok(Step::Settle(a))
        }
        _ => Ok(Step::Idle),
    }
}
pub(crate) async fn verify_target(home: &Path, a: &Active) -> Result<bool> {
    let ledger = load(home)?;
    if ledger.active.as_ref() != Some(a) {
        return Ok(false);
    }
    let home = home.to_owned();
    let s = a.snapshot.clone().context("missing snapshot")?;
    let verified = tokio::task::spawn_blocking({
        let home = home.clone();
        move || s.verify(&home)
    })
    .await?;
    if let Err(error) = verified {
        fail(&home, &ledger, &error.to_string())?;
        return Ok(false);
    }
    Ok(true)
}
pub(crate) fn reserve(home: &Path, a: &Active) -> Result<Uuid> {
    let ledger = load(home)?;
    ensure!(ledger.active.as_ref() == Some(a), "DESKTOP_HANDOFF_CHANGED");
    let mut dispatched = a.clone();
    let id = Uuid::new_v4();
    dispatched.phase = Phase::Stopping;
    dispatched.stop_request_id = Some(id);
    replace(home, &ledger, Some(dispatched), Some(&a.original()))?;
    Ok(id)
}
pub(crate) fn settle(home: &Path, identity: &HostIdentity, a: &Active) -> Result<()> {
    let _guard = lock(home)?;
    let mut l = load(home)?;
    ensure!(
        l.active.as_ref() == Some(a) && clean(home, a)?,
        "DESKTOP_HANDOFF_CHANGED"
    );
    let s = a.snapshot.as_ref().context("missing target")?;
    ensure!(
        s.exe(home) == std::env::current_exe()?.canonicalize()?
            && identity.executable_digest.as_ref() == Some(&s.digest),
        "incorrect successor payload"
    );
    l.attached = Some(Build {
        generation: identity.generation.parse()?,
        identity: s.backend.clone(),
        handoff_id: Some(a.request_id),
        settled_handoff: a.proof(),
    });
    l.current = Some(s.clone());
    l.intent = Intent::Attach;
    l.active = None;
    save(home, &l)?;
    drop(_guard);
    snapshot::collect(home)?;
    Ok(())
}
