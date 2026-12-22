use super::RuntimeSettlement;
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    os::unix::process::ExitStatusExt,
    path::Path,
    process::ExitStatus,
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) struct Settlement {
    pub status: Option<ExitStatus>,
    pub requested_signals: Vec<i32>,
}

pub(super) struct Lifecycle<'a> {
    pub log: Option<&'a Path>,
    pub output: Option<File>,
    first: Option<Observation>,
    cleanup: Vec<(&'static str, Settlement)>,
    settled_at_ms: Option<u64>,
    runtime_settlement: Option<RuntimeSettlement>,
}

struct Observation {
    phase: &'static str,
    trigger: &'static str,
    exits: Vec<(&'static str, ExitStatus)>,
    unconfirmed: Vec<&'static str>,
    launcher_signal: Option<i32>,
    owner_lost: bool,
    startup_deadline_reached: bool,
    observed_at_ms: Option<u64>,
}

fn wall_clock_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn exit_fields(role: &str, status: ExitStatus) -> Value {
    match status.code() {
        Some(code) => json!({"role":role,"exitCode":code}),
        None => json!({"role":role,"signal":status.signal()}),
    }
}

fn describe(role: &str, status: ExitStatus) -> String {
    match (status.code(), status.signal()) {
        (Some(code), _) => format!("{role} (exit {code})"),
        (_, Some(signal)) => format!("{role} (signal {signal})"),
        _ => format!("{role} (status unknown)"),
    }
}

fn unconfirmed_fields(role: &str) -> Value {
    let source = if cfg!(target_os = "macos") {
        format!("{role}Supervisor")
    } else {
        "launcherWait".to_owned()
    };
    json!({"role":role,"childStatus":"unknown","source":source})
}

impl<'a> Lifecycle<'a> {
    pub fn new(log: Option<&'a Path>) -> io::Result<Self> {
        Ok(Self {
            log,
            output: log
                .map(|path| OpenOptions::new().append(true).open(path))
                .transpose()?,
            first: None,
            cleanup: Vec::new(),
            settled_at_ms: None,
            runtime_settlement: None,
        })
    }

    pub fn observe(
        &mut self,
        phase: &'static str,
        statuses: [(&'static str, io::Result<Option<ExitStatus>>); 3],
        launcher_signal: Option<i32>,
        owner_lost: bool,
        timeout: bool,
    ) -> bool {
        if self.first.is_some() {
            return true;
        }
        // 记录同一轮 poll 的全集；数组中的位置不代表不同进程退出的先后。
        let mut exits = Vec::new();
        let mut unconfirmed = Vec::new();
        for (role, status) in statuses {
            match status {
                Ok(Some(status)) => exits.push((role, status)),
                Ok(None) => {}
                Err(_) => unconfirmed.push(role),
            }
        }
        let trigger = if !unconfirmed.is_empty() {
            "childStatusUnknown"
        } else if phase == "startup" && !exits.is_empty() {
            "childExit"
        } else if timeout {
            "startupTimeout"
        } else if launcher_signal.is_some() {
            "launcherSignal"
        } else if owner_lost {
            "ownerLost"
        } else if !exits.is_empty() {
            "childExit"
        } else {
            return false;
        };
        self.first = Some(Observation {
            phase,
            trigger,
            exits,
            unconfirmed,
            launcher_signal,
            owner_lost,
            startup_deadline_reached: timeout,
            observed_at_ms: wall_clock_ms(),
        });
        self.record("stopping");
        true
    }

    pub fn settled(&mut self, role: &'static str, settlement: Settlement) {
        self.cleanup.push((role, settlement));
    }

    pub fn finish_observation(&mut self, runtime_settlement: RuntimeSettlement) {
        self.settled_at_ms = wall_clock_ms();
        self.runtime_settlement = Some(runtime_settlement);
    }

    pub fn permits_cleanup_receipt(&self) -> bool {
        self.first.as_ref().is_some_and(|v| {
            // 就绪前若已观察到子进程退出，不扩大原有的持久清理回执授权。
            (v.phase != "startup"
                || v.exits.is_empty()
                    && !v.startup_deadline_reached
                    && matches!(v.trigger, "launcherSignal" | "ownerLost"))
                && v.unconfirmed.is_empty()
                && self
                    .cleanup
                    .iter()
                    .all(|(role, v)| v.status.is_some_and(|s| *role != "tui" || s.success()))
        })
    }

    /// 启动阶段的失败只在所有受管子进程均已得到 wait 状态、且 Runtime
    /// 通过专用 FD 证明清理完成时才可形成一次性 recovery proof。
    pub fn permits_startup_cleanup_receipt(&self) -> bool {
        let core_settled = self
            .cleanup
            .iter()
            .find(|(role, _)| *role == "core")
            .is_some_and(|(_, settlement)| settlement.status.is_some());
        let runtime_settled = self
            .cleanup
            .iter()
            .find(|(role, _)| *role == "runtime")
            .is_some_and(|(_, settlement)| settlement.status.is_some());
        self.first.as_ref().is_some_and(|v| {
            v.phase == "startup"
                && v.trigger == "childExit"
                && v.unconfirmed.is_empty()
                && self
                    .runtime_settlement
                    .is_some_and(|s| s.cleanup_confirmed())
                && core_settled
                && runtime_settled
        })
    }

    pub fn unexpected_core_exit(&self) -> bool {
        self.first.as_ref().is_some_and(|v| {
            v.phase == "running"
                && v.trigger == "childExit"
                && v.exits.iter().any(|(role, _)| *role == "core")
        })
    }

    pub fn error(&self, has_tui: bool) -> Option<String> {
        let v = self.first.as_ref()?;
        let observed = |only_failed: bool| {
            v.exits
                .iter()
                .filter(|(_, status)| !only_failed || !status.success())
                .map(|(role, status)| describe(role, *status))
                .collect::<Vec<_>>()
                .join(", ")
        };
        if !v.unconfirmed.is_empty() {
            return Some(format!(
                "child status unconfirmed: {}",
                v.unconfirmed.join(", ")
            ));
        }
        if v.trigger == "startupTimeout" {
            return Some("local Harness startup timed out".into());
        }
        if v.trigger == "childExit" {
            if v.phase == "startup" {
                return Some(format!(
                    "stopped before becoming ready: {}",
                    observed(false)
                ));
            }
            if has_tui && !v.exits.iter().any(|(role, _)| *role == "tui") {
                return Some(format!(
                    "service exit observed before a TUI exit: {}",
                    observed(false)
                ));
            }
        }
        if v.exits.iter().any(|(_, status)| !status.success()) {
            return Some(format!("observed child exit: {}", observed(true)));
        }
        let owner_stop = matches!(v.trigger, "launcherSignal" | "ownerLost");
        // 就绪前已接受 owner 停止时，Runtime 可在独立 FD 确认清理后以 1 报告输出失败。
        let startup_output_failure = owner_stop
            && v.phase == "startup"
            && v.exits.is_empty()
            && self.runtime_settlement == Some(RuntimeSettlement::OutputFailureAfterCleanup);
        let failed = self
            .cleanup
            .iter()
            .filter_map(|(role, v)| {
                let Some(status) = v.status else {
                    return Some(format!("{role} (child status unconfirmed)"));
                };
                let expected = status.success()
                    || *role == "runtime" && startup_output_failure
                    || owner_stop
                        && status.signal() == Some(libc::SIGTERM)
                        && v.requested_signals.contains(&libc::SIGTERM);
                (!expected).then(|| describe(role, status))
            })
            .collect::<Vec<_>>();
        (!failed.is_empty()).then(|| format!("child failed during cleanup: {}", failed.join(", ")))
    }

    pub fn report(&self, state: &str) -> Value {
        let mut value = json!({"state":state});
        if let Some(v) = &self.first {
            value["phase"] = v.phase.into();
            value["trigger"] = v.trigger.into();
            value["observedAtMs"] = v.observed_at_ms.into();
            if let Some(at) = self.settled_at_ms {
                value["settledAtMs"] = at.into();
            }
            if let Some(runtime) = self.runtime_settlement {
                value["runtimeCleanupConfirmed"] = runtime.cleanup_confirmed().into();
            }
            value["observedExits"] = v
                .exits
                .iter()
                .map(|(role, status)| exit_fields(role, *status))
                .collect();
            if !v.unconfirmed.is_empty() {
                value["unconfirmedChildren"] = v
                    .unconfirmed
                    .iter()
                    .map(|role| unconfirmed_fields(role))
                    .collect();
            }
            if let Some(signal) = v.launcher_signal {
                value["launcherSignal"] = signal.into();
            }
            if v.owner_lost {
                value["ownerLost"] = true.into();
            }
            if v.startup_deadline_reached {
                value["startupDeadlineReached"] = true.into();
            }
            if !self.cleanup.is_empty() {
                value["cleanup"] = self
                    .cleanup
                    .iter()
                    .map(|(role, v)| {
                        let mut row = match v.status {
                            Some(status) => exit_fields(role, status),
                            None => unconfirmed_fields(role),
                        };
                        row["terminationRequested"] = (!v.requested_signals.is_empty()).into();
                        row["requestedSignals"] = json!(v.requested_signals);
                        row
                    })
                    .collect();
            }
        }
        value
    }

    pub fn record(&self, state: &str) {
        let row = self.report(state);
        let line = format!("{row}\n");
        if let Some(mut file) = self.output.as_ref()
            && file.write_all(line.as_bytes()).is_ok()
        {
            return;
        }
        // 使用者可以先关闭或停止读取 stderr 导致管道写满；受管子进程的回收不能依赖该管道仍可写。
        super::write_stderr_bytes(line.into_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observing_an_exit_is_not_permission_to_write_a_recovery_receipt() {
        let clean = ExitStatus::from_raw(0);
        let killed = ExitStatus::from_raw(libc::SIGKILL);
        let mut lifecycle = Lifecycle::new(None).unwrap();
        // 与 owner 丢失同轮观察到的就绪前退出仍没有清理回执。
        lifecycle.observe(
            "startup",
            [
                ("core", Ok(Some(clean))),
                ("runtime", Ok(None)),
                ("tui", Ok(None)),
            ],
            None,
            true,
            false,
        );
        assert!(!lifecycle.permits_cleanup_receipt());
        assert!(!lifecycle.unexpected_core_exit());

        let mut lifecycle = Lifecycle::new(None).unwrap();
        lifecycle.observe(
            "running",
            [
                ("core", Ok(Some(clean))),
                ("runtime", Ok(None)),
                ("tui", Ok(Some(killed))),
            ],
            None,
            false,
            false,
        );
        lifecycle.settled(
            "tui",
            Settlement {
                status: Some(killed),
                requested_signals: vec![],
            },
        );
        assert!(lifecycle.unexpected_core_exit());
        assert!(!lifecycle.permits_cleanup_receipt());

        let mut startup = Lifecycle::new(None).unwrap();
        startup.observe(
            "startup",
            [
                ("core", Ok(Some(clean))),
                ("runtime", Ok(Some(clean))),
                ("tui", Ok(None)),
            ],
            None,
            false,
            false,
        );
        startup.settled(
            "core",
            Settlement {
                status: Some(clean),
                requested_signals: vec![],
            },
        );
        startup.settled(
            "runtime",
            Settlement {
                status: Some(clean),
                requested_signals: vec![],
            },
        );
        startup.finish_observation(RuntimeSettlement::CleanExit);
        assert!(startup.permits_startup_cleanup_receipt());

        let mut lifecycle = Lifecycle::new(None).unwrap();
        lifecycle.observe(
            "running",
            [
                ("core", Ok(Some(clean))),
                ("runtime", Ok(Some(clean))),
                ("tui", Ok(None)),
            ],
            None,
            false,
            false,
        );
        assert!(lifecycle.unexpected_core_exit());
        assert!(lifecycle.permits_cleanup_receipt());
        assert!(lifecycle.error(false).is_none());
    }
}
