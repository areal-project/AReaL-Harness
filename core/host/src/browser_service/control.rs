use super::*;

impl Page {
    pub fn snapshot(&self) -> Value {
        self.state.borrow().clone()
    }
    pub fn current(&self, host: &Host, pixels: bool) -> Result<Value> {
        self.authorized(host, &permissions("browser.session.subscribe", "", pixels))
    }
    pub fn authorized(&self, host: &Host, required: &Permissions) -> Result<Value> {
        let state = self.state.borrow();
        let local = self.authority.device.is_none() && self.authority.remote.is_none();
        ensure!(
            !required.contains(&Permission::LocalHuman) || local,
            "FORBIDDEN"
        );
        let capabilities = ["observe", "submit", "manage"]
            .into_iter()
            .filter(|v| match *v {
                "submit" => required.contains(&Permission::Submit),
                "manage" => required.contains(&Permission::Manage),
                _ => true,
            });
        let target = &state["fence"]["page"]["target"];
        if let Some(device) = &self.authority.device {
            ensure!(
                host.loopback.current(Some(device))
                    && capabilities
                        .clone()
                        .all(|cap| host.loopback.browser_permits(device, cap)),
                "FORBIDDEN"
            );
        }
        if let Some((generation, revision, kind, transport)) = &self.authority.remote {
            let config = host.remote.snapshot(&host.migration)?;
            let active =
                gateway_owner::grant(&config["config"], &self.principal).context("FORBIDDEN")?;
            ensure!(
                host.gateway.current(generation)
                    && gateway_owner::transport_key(&config["config"], *kind) == *transport
                    && active["revision"] == *revision
                    && gateway_owner::grant_allows_project(&active, id(&target["projectId"])?)
                    && active["capabilities"]
                        .as_array()
                        .is_some_and(|c| capabilities
                            .clone()
                            .all(|cap| c.iter().any(|v| v == cap))),
                "FORBIDDEN"
            );
        }
        let grant = host.browsers().deployment()?.permit(
            host,
            &self.principal,
            &self.project,
            target,
            required,
        )?;
        let (_, generation, _) =
            host.schedules
                .connections
                .workbench_identity(host, &self.project, &self.lease)?;
        ensure!(
            target["serviceGeneration"] == generation,
            "STALE_GENERATION"
        );
        Ok(grant)
    }
    pub fn validate(&self, fence: &Value) -> Result<()> {
        let state = self.state.borrow();
        let current = &state["fence"];
        ensure!(
            current["page"] == fence["page"]
                && current["documentGeneration"] == fence["documentGeneration"]
                && current["pageGeneration"] == fence["pageGeneration"],
            "STALE_GENERATION"
        );
        ensure!(
            current["controlEpoch"] == fence["controlEpoch"],
            "STALE_EPOCH"
        );
        ensure!(state["phase"] == "ready", "CONTROL_BUSY");
        Ok(())
    }
    fn change(&self, cause: &str, owner: &str, phase: &str) {
        let mut s = self.state.borrow_mut();
        s["revision"] = json!(s["revision"].as_u64().unwrap() + 1);
        s["owner"] = json!(owner);
        s["phase"] = json!(phase);
        s["cleanupConfirmed"] = json!(phase == "closed");
        let _ = self.updates.send(json!({"state":*s,"cause":cause}));
    }
    pub fn begin(&self, method: &str) {
        if method == "browser.session.open" {
            return;
        }
        if matches!(
            method,
            "browser.control.take" | "browser.control.release" | "browser.close"
        ) {
            let mut s = self.state.borrow_mut();
            s["fence"]["controlEpoch"] = json!(s["fence"]["controlEpoch"].as_u64().unwrap() + 1);
            self.plan.take();
            self.capture.take();
            self.selection.take();
        }
        self.change(
            "control",
            "transferring",
            if method == "browser.close" {
                "closing"
            } else {
                "draining"
            },
        );
    }
    pub fn busy(&self) -> bool {
        self.executing.get()
    }
    pub fn fail(&self) {
        self.change("crash", "closed", "failed");
    }
    pub async fn perform(
        &self,
        host: &Host,
        method: &str,
        params: &Value,
        command: &str,
        required: &Permissions,
    ) -> Result<Value> {
        if self.executing.get() {
            tokio::time::timeout(Duration::from_secs(12), self.drained.notified()).await?;
        }
        let pixels = required.contains(&Permission::Capture);
        let grant = self.authorized(host, required)?;

        if params["userIntent"] == true || method == "browser.session.open" {
            ensure!(
                grant["intent"]["method"] == method
                    && grant["intent"]["commandId"] == command
                    && grant["intent"]["params"] == *params,
                "FORBIDDEN"
            );
        }
        let fence = self.snapshot()["fence"].clone();
        let mut input = params.clone();
        input["commandId"] = json!(command);
        let result = host
            .browsers()
            .deployment()?
            .request_checked(method, &fence, &input, || {
                self.authorized(host, required)?;
                ensure!(self.state.borrow()["fence"] == fence, "STALE_GENERATION");
                Ok(())
            })
            .await?;
        self.authorized(host, required)?;
        if pixels && result["blocked"] == true && self.state.borrow()["fence"] == fence {
            self.change("blocked", "human", "ready");
            anyhow::bail!("CAPTURE_BLOCKED");
        }
        ensure!(
            result["confirmed"] == true && self.state.borrow()["fence"] == fence,
            "PROVIDER_LOST"
        );
        let mut extra = json!({});
        match method {
            "browser.session.open" => self.change("opened", "agent", "ready"),
            "browser.control.take" => {
                ensure!(result["drained"] == true, "PROVIDER_LOST");
                self.change("control", "human", "ready")
            }
            "browser.control.release" => self.change("control", "agent", "ready"),
            "browser.close" => {
                ensure!(result["cleanupConfirmed"] == true, "PROVIDER_LOST");
                self.change("closed", "closed", "closed");
            }
            _ => {
                extra = self.media(host, method, params, &result).await?;
                self.authorized(host, required)?;
                self.change("control", "human", "ready");
            }
        }
        extra["state"] = self.snapshot();
        Ok(extra)
    }
}
impl BrowserService {
    pub async fn tool(
        &self,
        host: &Host,
        project: &str,
        lease: &str,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        let page = self
            .pages
            .borrow()
            .values()
            .find(|p| {
                p.project == project
                    && p.lease == lease
                    && p.snapshot()["fence"]["page"]["target"]["threadId"] == params["threadId"]
            })
            .cloned()
            .context("FORBIDDEN")?;
        let state = page.snapshot();
        let fence = &state["fence"];
        let pixels = matches!(
            params["arguments"]["operation"].as_str(),
            Some("capture" | "observe")
        );
        let required = permissions(method, "", pixels);
        page.authorized(host, &required)?;
        ensure!(
            state["owner"] == "agent" && state["phase"] == "ready" && !page.executing.get(),
            "CONTROL_BUSY"
        );
        let args = &params["arguments"];
        ensure!(
            args["operation"] == "describe"
                || args["parameters"]["pageId"] == fence["page"]["pageId"],
            "FORBIDDEN"
        );
        let prepare = method == "areal/browser/prepare";
        let mut original = params.clone();
        let approval = original
            .as_object_mut()
            .context("INVALID_PARAMS")?
            .remove("browserApproval");
        let digest = |plan: &Value| {
            areal_local_service::storage::digest(
                json!([original, plan, fence, lease]).to_string().as_bytes(),
            )
        };
        if !prepare && args["operation"] != "describe" {
            let approved = approval.context("FORBIDDEN")?;
            ensure!(
                page.plan.take() == Some(digest(&approved["plan"])),
                "STALE_EPOCH"
            );
        }
        page.executing.set(true);
        struct Drain<'a>(&'a Page);
        impl Drop for Drain<'_> {
            fn drop(&mut self) {
                self.0.executing.set(false);
                self.0.drained.notify_waiters();
            }
        }
        let _drain = Drain(&page);
        let mut result = self
            .deployment()?
            .request_checked(method, fence, params, || {
                page.authorized(host, &required).map(|_| ())
            })
            .await?;
        let changed = result
            .as_object_mut()
            .and_then(|map| map.remove("documentChanged"))
            == Some(json!(true));
        page.authorized(host, &required)?;
        // 已派发的调用可以结算原 Core 请求，但迟到的计划和页面变化不能写入接管后的代际。
        if !prepare && page.snapshot()["phase"] == "draining" {
            let _: areal_protocol::DynamicToolResponse = serde_json::from_value(result.clone())?;
            return Ok(result);
        }
        page.validate(fence)?;
        if prepare {
            *page.plan.borrow_mut() = Some(digest(&result));
        } else if changed {
            page.state.borrow_mut()["fence"]["documentGeneration"] =
                json!(fence["documentGeneration"].as_u64().unwrap() + 1);
            page.plan.take();
            page.change("navigation", "agent", "ready");
        }
        Ok(result)
    }
}
