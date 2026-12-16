//! 只有本机桌面的活动项目可提示监督端预热。此处不连接 Core，不创建 Page、租约或订阅。
use super::*;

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
        let owner = (project.to_owned(), generation.to_owned());
        let previous = service.standby.replace(Some(owner.clone()));
        let connection = connection.to_owned();
        let host = self.clone();
        tokio::task::spawn_local(async move {
            if let Some(previous) = previous.filter(|previous| previous != &owner) {
                host.browsers().retire_standby(&previous).await;
            }
            let _ = host.request_standby(&connection, &owner).await;
        });
    }

    async fn request_standby(&self, connection: &str, owner: &(String, String)) -> Result<()> {
        let service = self.browsers();
        let deployment = service.deployment()?;
        let (project, generation) = owner;
        let target = json!({"projectId":project,"serviceGeneration":generation});
        let required = permissions("browser.session.open", "", false);
        let authorize = || {
            self.admission()?;
            ensure!(
                service.standby.borrow().as_ref() == Some(owner),
                "STALE_GENERATION"
            );
            let client = service.client(connection).context("FORBIDDEN")?;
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
        let fence = json!({"workspaceId":project,"serviceGeneration":generation,"providerGeneration":deployment.generation});
        deployment
            .request_checked("standby.prepare", &fence, &params, authorize)
            .await?;
        Ok(())
    }

    // 复用已有的提供方存活检查，只读项目状态。休眠、退出和服务换代都撤销原代提示。
    pub(super) fn retire_stale_standby(self: &Rc<Self>) {
        let mut current = self.browsers().standby.borrow_mut();
        let Some((project, generation)) = current.as_ref() else {
            return;
        };
        if self.slots.borrow().get(project).is_some_and(|slot| {
            slot.state == "ready"
                && slot
                    .service
                    .as_ref()
                    .is_some_and(|s| &s.identity.generation == generation)
        }) {
            return;
        }
        let previous = current.take().expect("checked standby");
        let host = self.clone();
        tokio::task::spawn_local(async move {
            host.browsers().retire_standby(&previous).await;
        });
    }
}

impl BrowserService {
    async fn retire_standby(&self, (project, generation): &(String, String)) {
        let Ok(deployment) = self.deployment() else {
            return;
        };
        let fence = json!({"workspaceId":project,"serviceGeneration":generation,"providerGeneration":deployment.generation});
        let _ = deployment
            .request_checked("standby.retire", &fence, &json!({}), || {
                deployment.current()
            })
            .await;
    }
}
