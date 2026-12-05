use super::*;
use crate::handoff::unattended::{self, Step};
impl Host {
    pub(super) async fn progress_handoffs(&self) {
        let mut changes = self.changes.subscribe();
        let mut previous_error = None;
        let mut next_reconciliation = tokio::time::Instant::now();
        loop {
            let error = self
                .progress_handoff(&mut next_reconciliation)
                .await
                .err()
                .map(|e| e.to_string());
            if error != previous_error
                && let Some(message) = &error
            {
                eprintln!("Host handoff: {message}");
            }
            previous_error = error;
            tokio::select! {
                _ = changes.changed() => tokio::time::sleep(Duration::from_millis(250)).await,
                _ = tokio::time::sleep(Duration::from_secs(30)) => {},
            }
        }
    }
    async fn progress_handoff(&self, next_reconciliation: &mut tokio::time::Instant) -> Result<()> {
        match unattended::next(&self.home, &self.identity)? {
            Step::Idle => {}
            Step::Reconcile(id) => {
                let now = tokio::time::Instant::now();
                if now >= *next_reconciliation {
                    *next_reconciliation = now + Duration::from_secs(30);
                    if let Some(receipt) = self.reconcile(&id.to_string()).await?
                        && receipt["state"] == "completed"
                    {
                        self.exit.notify_one();
                    }
                }
            }
            Step::Check(active) => {
                self.admission()?;
                if self.gateway.pending.get() > 0
                    || self.migration.vault.idle().is_err()
                    || (active.strategy == StopStrategy::IfIdle && !self.activity().await.is_idle())
                {
                    return Ok(());
                }
                if !unattended::verify_target(&self.home, &active).await? {
                    return Ok(());
                }
                let Ok(_gate) = self.host_stop_gate.try_lock() else {
                    return Ok(());
                };
                self.admission()?;
                if !matches!(
                    self.reserved_update_stop()?,
                    updates::UpdateStopReservation::None
                ) || self.gateway.pending.get() > 0
                    || self.migration.vault.idle().is_err()
                {
                    return Ok(());
                }
                let id = unattended::reserve(&self.home, &active)?;
                let _active = self.stop_admission.begin();
                let receipt = self
                    .stop_host_new(
                        Stop {
                            request_id: id.to_string(),
                            expected_generation: self.identity.generation.clone(),
                            strategy: active.strategy,
                            suppress_scheduling: false,
                            project_id: None,
                            service_generation: None,
                        },
                        active.strategy == StopStrategy::IfIdle,
                    )
                    .await?;
                if receipt["state"] == "completed" {
                    self.exit.notify_one();
                }
            }
            Step::Settle(active) => {
                if !self.handoff_ready()? {
                    return Ok(());
                }
                let Ok(_gate) = self.host_stop_gate.try_lock() else {
                    return Ok(());
                };
                self.admission()?;
                unattended::settle(&self.home, &self.identity, &active)?;
            }
        }
        Ok(())
    }
    pub(in crate::server) fn handoff_ready(&self) -> Result<bool> {
        if !self.schedules.ready.get() {
            return Ok(false);
        }
        if self.remote.native_owner()?.is_some() {
            let snapshot = self.remote.snapshot(&self.migration)?;
            let state = self.gateway_state_snapshot(
                snapshot["sourceId"]
                    .as_str()
                    .context("missing gateway source")?,
                snapshot.clone(),
            )?;
            if (state["enabled"] == true && state["connected"] != true)
                || (state["directEnabled"] == true
                    && state["directUrl"].as_str().is_none_or(str::is_empty))
                || (snapshot["config"]["relayLocal"]["enabled"] == true
                    && self.gateway.local_relay.state()["phase"] != "running")
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}
