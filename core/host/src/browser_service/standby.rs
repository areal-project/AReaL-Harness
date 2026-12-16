//! 只有本机桌面的活动项目可提示监督端预热。此处不连接 Core，不创建 Page、租约或订阅。
use super::*;

#[derive(Clone)]
struct Hint {
    project: String,
    generation: String,
    connection: String,
    epoch: u64,
}

impl Hint {
    fn fence(&self, deployment: &Deployment) -> Value {
        json!({"workspaceId":self.project,"serviceGeneration":self.generation,
            "providerGeneration":deployment.generation,"standbyEpoch":self.epoch})
    }
}

#[derive(Default)]
pub(super) struct Standby {
    epoch: u64,
    desired: Option<Hint>,
    tracked: Option<Hint>,
    retiring: bool,
    running: bool,
}

enum Transition {
    Prepare(Hint),
    Retire(Hint),
}

impl Standby {
    fn next(&self) -> Option<Transition> {
        if let Some(previous) = &self.tracked {
            if self.retiring
                || self.desired.as_ref().is_none_or(|next| {
                    next.project != previous.project || next.generation != previous.generation
                })
            {
                return Some(Transition::Retire(previous.clone()));
            }
            if self
                .desired
                .as_ref()
                .is_some_and(|next| next.epoch == previous.epoch)
            {
                return None;
            }
        }
        self.desired.clone().map(Transition::Prepare)
    }
}

impl Host {
    pub(in crate::server) fn prepare_browser_standby(
        self: &Rc<Self>,
        connection: &str,
        project: &str,
        generation: &str,
    ) {
        let service = self.browsers();
        if !service.deployment().is_ok_and(|d| d.bundled.is_some()) {
            return;
        }
        let mut state = service.standby.borrow_mut();
        state.epoch += 1;
        state.desired = Some(Hint {
            project: project.into(),
            generation: generation.into(),
            connection: connection.into(),
            epoch: state.epoch,
        });
        drop(state);
        self.drive_standby();
    }

    // 每个 Host 仅有一个发送者。等待旧代退出时只保留最后一个目标。
    fn drive_standby(self: &Rc<Self>) {
        let mut state = self.browsers().standby.borrow_mut();
        if state.running || state.next().is_none() {
            return;
        }
        state.running = true;
        let host = self.clone();
        tokio::task::spawn_local(async move {
            let service = host.browsers();
            loop {
                let action = service.standby.borrow().next();
                match action {
                    None => break,
                    Some(Transition::Retire(previous)) => {
                        service.standby.borrow_mut().retiring = true;
                        if service.retire_standby(&previous).await.is_err() {
                            // 保留原目标，由已有的提供方存活检查重试。
                            break;
                        }
                        let mut state = service.standby.borrow_mut();
                        state.tracked = None;
                        state.retiring = false;
                    }
                    Some(Transition::Prepare(hint)) => {
                        if host.request_standby(&hint).await.is_err() {
                            let mut state = service.standby.borrow_mut();
                            if state.epoch == hint.epoch {
                                state.desired = None;
                            }
                            // 写后失权、换代或丢失响应都可能已经创建了进程。
                            state.retiring = state.tracked.is_some();
                        }
                    }
                }
            }
            service.standby.borrow_mut().running = false;
        });
    }

    async fn request_standby(&self, hint: &Hint) -> Result<()> {
        let service = self.browsers();
        let deployment = service.deployment()?;
        let project = &hint.project;
        let target = json!({"projectId":project,"serviceGeneration":hint.generation});
        let required = permissions("browser.session.open", "", false);
        let authorize = || {
            self.admission()?;
            ensure!(
                service
                    .standby
                    .borrow()
                    .desired
                    .as_ref()
                    .is_some_and(|next| next.epoch == hint.epoch),
                "STALE_GENERATION"
            );
            let client = service.client(&hint.connection).context("FORBIDDEN")?;
            let authority = Authority {
                desktop: client.desktop,
                ..Default::default()
            };
            ensure!(
                client.interactive && authority.interactive(self, "local-desktop"),
                "FORBIDDEN"
            );
            ensure!(
                service.profile(project).exclusive.try_lock().is_ok(),
                "CONTROL_BUSY"
            );
            deployment.permit(
                self,
                "local-desktop",
                &authority,
                project,
                &target,
                &required,
            )?;
            Ok(())
        };
        authorize()?;
        let params =
            json!({"profileDomain":BrowserService::profile_domain(project, "local-desktop")?});
        service.standby.borrow_mut().tracked = Some(hint.clone());
        let reply = deployment
            .request_checked(
                "standby.prepare",
                &hint.fence(deployment),
                &params,
                authorize,
            )
            .await?;
        ensure!(reply["confirmed"] == true, "PROVIDER_LOST");
        Ok(())
    }

    // 复用已有的提供方存活检查，只读项目状态。休眠、退出和服务换代都撤销原代提示。
    pub(super) fn retire_stale_standby(self: &Rc<Self>) {
        let mut state = self.browsers().standby.borrow_mut();
        if let Some(hint) = &state.desired
            && !self.slots.borrow().get(&hint.project).is_some_and(|slot| {
                slot.state == "ready"
                    && slot
                        .service
                        .as_ref()
                        .is_some_and(|s| s.identity.generation == hint.generation)
            })
        {
            state.desired = None;
        }
        drop(state);
        self.drive_standby();
    }
}

impl BrowserService {
    #[cfg(test)]
    pub(in crate::server) fn prepared_standby(&self, project: &str) -> bool {
        let state = self.standby.borrow();
        !state.running
            && !state.retiring
            && state
                .tracked
                .as_ref()
                .is_some_and(|slot| slot.project == project)
    }

    async fn retire_standby(&self, hint: &Hint) -> Result<()> {
        let deployment = self.deployment()?;
        let reply = deployment
            .request_checked(
                "standby.retire",
                &hint.fence(deployment),
                &json!({}),
                || deployment.current(),
            )
            .await?;
        ensure!(reply["cleanupConfirmed"] == true, "PROVIDER_LOST");
        Ok(())
    }
}
