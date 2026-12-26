//! 浏览器工具连接由 Host 持有，原生父连接只订阅通知。
use super::*;
use crate::server::browser_service::BrowserProvider;
impl Connections {
    pub(crate) async fn frontend_browser_lease(
        &self,
        host: &Rc<Host>,
        provider: &BrowserProvider,
        project: &str,
    ) -> Result<Option<String>> {
        if matches!(provider, BrowserProvider::NativeWebView(page) if !page.alive())
            || matches!(provider, BrowserProvider::DisabledForExternalMcp)
            || (matches!(provider, BrowserProvider::HostChromium) && !self.browsers.owns(project))
        {
            return Ok(None);
        }
        let _gate = self.browsers.attach.lock().await;
        if matches!(provider, BrowserProvider::HostChromium) {
            self.browsers.deployment()?.alive().await?;
        }
        self.browsers.check_provider(project, provider)?;
        let lease = self.browser_owner(host, project).await?;
        self.browsers.check_provider(project, provider)?;
        Ok(Some(lease))
    }

    async fn browser_owner(&self, host: &Rc<Host>, project: &str) -> Result<String> {
        if let Some(lease) = self.browsers.leases.borrow().get(project)
            && self.workbench_identity(host, project, lease).is_ok()
        {
            return Ok(lease.clone());
        }
        let attached = self.workbench_desktop_attach(host, project).await?;
        let lease = attached["lease"]
            .as_str()
            .context("INVALID_RESPONSE")?
            .to_string();
        self.browsers
            .leases
            .borrow_mut()
            .insert(project.into(), lease.clone());
        Ok(lease)
    }
    // 仅 Host 连接可以发布浏览器工具，桌面连接只订阅通知。
    pub(crate) fn frontend_project_ready(&self, host: &Rc<Host>, project: &str) {
        self.frontend_watch_notices(host, project);
        if !self.browsers.router.disabled() && self.browsers.owns(project) {
            let host = host.clone();
            let project = project.to_owned();
            tokio::task::spawn_local(async move {
                let _ = host
                    .schedules
                    .connections
                    .frontend_publish_browser(&host, &BrowserProvider::HostChromium, &project)
                    .await;
            });
        }
    }

    pub(crate) fn frontend_watch_notices(&self, host: &Rc<Host>, project: &str) {
        if !host.gateway.workbench.desktop.watching() {
            return;
        }
        let host = host.clone();
        let project = project.to_owned();
        tokio::task::spawn_local(async move {
            let _ = super::super::task_catalog::watch_owner(&host, &project).await;
        });
    }

    pub(crate) fn frontend_notice(&self, host: &Host, project: &str, event: &Value) {
        let Some(source) = host.gateway.workbench.active_source() else {
            return;
        };
        let Ok(alias) =
            super::super::workbench_route::backend_project_alias(host, &source, project)
        else {
            return;
        };
        let notices = super::super::frontend_notices::from_event(
            &alias,
            event,
            chrono::Local::now().timestamp(),
        );
        for notice in &notices {
            host.gateway.workbench.desktop.publish(
                "host.notice",
                &json!({"generation":host.identity.generation,"notice":notice}),
            );
        }
    }

    async fn frontend_publish_browser(
        &self,
        host: &Rc<Host>,
        provider: &BrowserProvider,
        project: &str,
    ) -> Result<()> {
        let Some(lease) = self.frontend_browser_lease(host, provider, project).await? else {
            return Ok(());
        };
        let identity = self.workbench_identity(host, project, &lease)?;
        let session = self.workbench_session(host, project, &lease)?;
        let caps = session
            .request("areal/capabilities", json!({"apiVersion":"areal.core.v1"}))
            .await?;
        ensure!(
            self.workbench_identity(host, project, &lease)? == identity,
            "RESYNC_REQUIRED"
        );
        if caps["features"]["browserToolAttachment"] != true
            || !caps["browserToolBundles"]
                .as_array()
                .is_some_and(|bundles| {
                    bundles
                        .iter()
                        .any(|bundle| bundle["bundleId"] == "areal.browser.v1")
                })
        {
            return Ok(());
        }
        self.browsers.check_provider(project, provider)?;
        session
            .request(
                "areal/task/tools/ready",
                json!({"bundles":["areal.browser.v1"]}),
            )
            .await?;
        ensure!(
            self.workbench_identity(host, project, &lease)? == identity,
            "RESYNC_REQUIRED"
        );
        Ok(())
    }

    pub(crate) fn frontend_owns(&self, lease: &str) -> bool {
        self.browsers
            .leases
            .borrow()
            .values()
            .any(|value| value == lease)
    }
}
