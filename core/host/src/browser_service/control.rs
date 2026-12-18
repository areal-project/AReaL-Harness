use super::*;

impl Authority {
    pub fn check(
        &self,
        host: &Host,
        principal: &str,
        target: &Value,
        required: &Permissions,
    ) -> Result<()> {
        let local = self.device.is_none() && self.remote.is_none();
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
        if let Some(device) = &self.device {
            ensure!(
                host.loopback.current(Some(device))
                    && capabilities
                        .clone()
                        .all(|cap| host.loopback.browser_permits(device, cap)),
                "FORBIDDEN"
            );
        }
        if let Some((generation, revision, kind, transport)) = &self.remote {
            let config = host.remote.snapshot(&host.migration)?;
            let active = gateway_owner::grant(&config["config"], principal).context("FORBIDDEN")?;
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
        Ok(())
    }
}
impl Page {
    pub async fn feature_query(
        &self,
        host: &Host,
        handler: &Feature,
        method: &str,
        params: &Value,
        required: &Permissions,
    ) -> Result<Value> {
        let fence = &params["fence"];
        let check = || {
            self.authorized(host, required)?;
            self.validate(fence)
        };
        let mut input = params.clone();
        input["captureGranted"] = json!(self.current(host, true).is_ok());
        let result = host
            .browsers()
            .deployment()?
            .request_checked(method, fence, &input, check)
            .await?;
        check()?;
        let value = (handler.handle)(host, self, params, &result).await?;
        check()?;
        Ok(value)
    }

    pub fn emit(&self, event: Value) {
        let _ = self.updates.send(event);
    }
    pub fn snapshot(&self) -> Value {
        self.state.borrow().clone()
    }
    pub fn current(&self, host: &Host, pixels: bool) -> Result<Value> {
        self.authorized(host, &permissions("browser.session.subscribe", "", pixels))
    }
    pub fn authorized(&self, host: &Host, required: &Permissions) -> Result<Value> {
        let state = self.state.borrow();
        let target = &state["fence"]["page"]["target"];
        self.authority
            .check(host, &self.principal, target, required)?;
        let grant = host.browsers().deployment()?.permit(
            host,
            &self.principal,
            &self.authority,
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
        self.validate_phase(fence, false)
    }
    pub fn validate_close(&self, fence: &Value) -> Result<()> {
        self.validate_phase(fence, true)
    }
    fn validate_phase(&self, fence: &Value, closing: bool) -> Result<()> {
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
        // 失效页仍占用会话，只有原页的关闭请求可继续向监督端确认清理。
        ensure!(
            state["phase"] == "ready" || (closing && state["phase"] == "failed"),
            "CONTROL_BUSY"
        );
        Ok(())
    }
    fn change(&self, cause: &str, owner: &str, phase: &str) {
        let mut s = self.state.borrow_mut();
        s["revision"] = json!(s["revision"].as_u64().unwrap() + 1);
        s["owner"] = json!(owner);
        s["phase"] = json!(phase);
        s["cleanupConfirmed"] = json!(phase == "closed");
        let _ = self
            .updates
            .send(json!({"state":*s,"cause":cause,"pages":*self.tabs.borrow()}));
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
            self.document.take();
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
    pub fn validate_tab(&self, params: &Value) -> Result<()> {
        let tabs = self.tabs.borrow();
        if params["op"] == "createTab" {
            ensure!(tabs.len() < 16, "LIMIT_EXCEEDED");
        }
        if let Some(id) = params.get("pageId") {
            ensure!(tabs.iter().any(|p| p["pageId"] == *id), "STALE_GENERATION");
        }
        Ok(())
    }
    fn commit_tabs(
        &self,
        params: &Value,
        result: &Value,
        fence: &Value,
        owner: &str,
    ) -> Result<Value> {
        let mut tabs = self.tabs.borrow().clone();
        let mut selected = fence["page"].clone();
        let mut extra = json!({"method":"browser.page.command","op":params["op"]});
        match params["op"].as_str() {
            Some("createTab") => {
                let id = validate_uuid(&result["next"]["page"]["pageId"])?;
                ensure!(!tabs.iter().any(|p| p["pageId"] == id), "PROVIDER_LOST");
                selected["pageId"] = json!(id);
                tabs.push(selected.clone());
            }
            Some("selectPage") => selected["pageId"] = params["pageId"].clone(),
            Some("closeTab") => {
                let index = tabs
                    .iter()
                    .position(|p| p["pageId"] == params["pageId"])
                    .context("STALE_GENERATION")?;
                if tabs.remove(index) == selected && !tabs.is_empty() {
                    selected = tabs[index.min(tabs.len() - 1)].clone();
                }
            }
            Some("closeSession") => tabs.clear(),
            Some("finalizeTabs") => {
                let ids = result["ids"].as_array().context("PROVIDER_LOST")?;
                ensure!(
                    params["keep"]
                        .as_array()
                        .context("INVALID_PARAMS")?
                        .iter()
                        .all(|entry| ids.contains(&entry["tabId"])),
                    "PROVIDER_LOST"
                );
                tabs.retain(|tab| ids.contains(&tab["pageId"]));
                if !tabs.is_empty() && !tabs.contains(&selected) {
                    selected = tabs
                        .iter()
                        .find(|tab| **tab == result["next"]["page"])
                        .context("PROVIDER_LOST")?
                        .clone();
                }
            }
            Some("setViewport") => extra["viewport"] = result["viewport"].clone(),
            _ => {}
        }
        ensure!(
            result["ids"] == json!(tabs.iter().map(|p| &p["pageId"]).collect::<Vec<_>>()),
            "PROVIDER_LOST"
        );
        if matches!(
            params["op"].as_str(),
            Some("selectPage" | "createTab" | "closeTab")
        ) {
            extra["pages"] = json!(tabs);
        }
        self.plan.take();
        self.selection.take();
        self.capture.take();
        if tabs.is_empty() {
            ensure!(result["cleanupConfirmed"] == true, "PROVIDER_LOST");
            self.tabs.replace(tabs);
            self.change("closed", "closed", "closed");
        } else {
            let next = &result["next"];
            let switched = selected != fence["page"];
            ensure!(
                next["page"] == selected
                    && next["controlEpoch"] == fence["controlEpoch"].as_u64().unwrap() + 1
                    && next["pageGeneration"]
                        == fence["pageGeneration"].as_u64().unwrap() + u64::from(switched)
                    && next["documentGeneration"].as_u64().is_some_and(|n| n > 0
                        && (switched || n >= fence["documentGeneration"].as_u64().unwrap())),
                "PROVIDER_LOST"
            );
            let v: areal_protocol::host::BrowserViewport =
                serde_json::from_value(result["viewport"].clone())?;
            ensure!(
                (1..=1920).contains(&v.width)
                    && (1..=1080).contains(&v.height)
                    && (0.5..=4.).contains(&v.scale),
                "PROVIDER_LOST"
            );
            self.viewport.replace(result["viewport"].clone());
            self.state.borrow_mut()["fence"] = next.clone();
            self.tabs.replace(tabs);
            self.change("navigation", owner, "ready");
        }
        Ok(extra)
    }
    // 页面脚本也可触发提交。只有原帧仍有效，才能撤销旧文档并同步新代次。
    pub(super) async fn refresh(&self, host: &Host, fence: &Value, result: &Value) -> Result<()> {
        self.validate(fence)?;
        let generation = result["documentGeneration"]
            .as_u64()
            .context("PROVIDER_LOST")?;
        ensure!(
            generation > fence["documentGeneration"].as_u64().unwrap(),
            "STALE_GENERATION"
        );
        let mut next = fence.clone();
        next["documentGeneration"] = json!(generation);
        next["controlEpoch"] = json!(fence["controlEpoch"].as_u64().unwrap() + 1);
        let state = self.snapshot();
        let owner = id(&state["owner"])?;
        self.change("navigation", owner, "draining");
        self.plan.take();
        self.capture.take();
        self.selection.take();
        let sync = host
            .browsers()
            .deployment()?
            .request_checked("sync", &next, &json!({}), || {
                self.current(host, true)?;
                ensure!(self.state.borrow()["fence"] == *fence, "STALE_GENERATION");
                Ok(())
            })
            .await;
        if !sync.is_ok_and(|r| r["confirmed"] == true) {
            self.fail();
            anyhow::bail!("PROVIDER_LOST")
        }
        self.state.borrow_mut()["fence"] = next;
        self.change("navigation", owner, "ready");
        Ok(())
    }
    pub fn busy(&self) -> bool {
        self.executing.get()
    }
    pub fn fail(&self) {
        self.change("crash", "closed", "failed");
    }
    /// 失败前未启动进程，或监督端已明确证实无存活目标，可安全释放会话槽位避免后续重试命中 CONTROL_BUSY。
    pub fn fail_cleaned(&self) {
        let mut s = self.state.borrow_mut();
        s["revision"] = json!(s["revision"].as_u64().unwrap() + 1);
        s["owner"] = json!("closed");
        s["phase"] = json!("failed");
        s["cleanupConfirmed"] = json!(true);
        let _ = self.updates.send(json!({"state":*s,"cause":"crash"}));
    }
    async fn desktop_input(
        &self,
        host: &Host,
        params: &Value,
        fence: &Value,
        required: &Permissions,
        intent: &Intent,
        command: &str,
    ) -> Result<Value> {
        let check = || {
            self.authorized(host, required)?;
            intent.verify(host, self, "browser.page.command", params, command)?;
            self.validate(fence)
        };
        check()?;
        let event = &params["event"];
        let resize = event["kind"] == "resize";
        let viewport = json!({"width":event["width"],"height":event["height"],"scale":2});
        if !resize || *self.viewport.borrow() != viewport {
            let response = host
                .browsers()
                .deployment()?
                .request_checked("desktopInput", fence, event, check)
                .await?;
            check()?;
            if response["rejected"] == true {
                return Ok(json!({"error":{"code":"STALE_GENERATION"}}));
            }
            ensure!(response["confirmed"] == true, "PROVIDER_LOST");
            if resize {
                ensure!(response["viewport"] == viewport, "PROVIDER_LOST");
                self.viewport.replace(viewport);
            }
            self.plan.take();
            self.capture.take();
            self.selection.take();
        }
        Ok(json!({"method":"browser.page.command","op":"input","state":self.snapshot()}))
    }
    pub async fn perform(
        &self,
        host: &Host,
        method: &str,
        params: &Value,
        command: &str,
        intent: Intent,
        required: &Permissions,
    ) -> Result<Value> {
        if self.executing.get() {
            tokio::time::timeout(Duration::from_secs(12), self.drained.notified()).await?;
        }
        let pixels = required.contains(&Permission::Capture);
        let check_before_open = || -> Result<Value> {
            let grant = self.authorized(host, required)?;
            intent.verify(host, self, method, params, command)?;
            if host.browsers().deployment()?.candidate
                && (params["userIntent"] == true
                    || method == "browser.session.open"
                    || method.ends_with(".command"))
            {
                ensure!(
                    grant["intent"]["method"] == method
                        && grant["intent"]["commandId"] == command
                        && grant["intent"]["params"] == *params,
                    "FORBIDDEN"
                );
            }
            Ok(grant)
        };
        if let Err(error) = check_before_open() {
            if method == "browser.session.open" {
                self.fail_cleaned();
            }
            return Err(error);
        }
        let fence = self.snapshot()["fence"].clone();
        if method == "browser.transfer.command" && params["op"] == "registerDocument" {
            // 文件名仅在 Host 使用。向受监督的浏览器和回执传递不透明引用。
            let prepared = self.register_document(host, params).await;
            self.authorized(host, required)?;
            intent.verify(host, self, method, params, command)?;
            ensure!(self.snapshot()["fence"] == fence, "STALE_GENERATION");
            self.change("control", "human", "ready");
            let Ok(document) = prepared else {
                return Ok(json!({"error":{"code":"FORBIDDEN"}}));
            };
            let value = json!({"method":method, "op":"registerDocument","documentRef":document.reference,"state":self.snapshot()});
            self.document.replace(Some(document));
            return Ok(value);
        }
        if required.contains(&Permission::DesktopInput) {
            return self
                .desktop_input(host, params, &fence, required, &intent, command)
                .await;
        }
        let mut input = params.clone();
        input
            .as_object_mut()
            .context("INVALID_PARAMS")?
            .remove("interactiveCapture");
        input["commandId"] = json!(command);
        if method == "browser.session.open" {
            input["desktopStandby"] = json!(self.authority.interactive(host, &self.principal));
            if !host.browsers().deployment()?.candidate {
                input["profileDomain"] = json!(BrowserService::profile_domain(
                    &self.project,
                    &self.principal
                )?);
            }
        }
        if required.contains(&Permission::InteractiveCapture) {
            input["interactiveCapture"] = json!(true);
        }
        if method == "browser.transfer.command" && params["op"] == "openDocument" {
            let reference = validate_uuid(&params["documentRef"])?;
            let path = self
                .resolve_document(host, reference, id(&params["scope"])?)
                .await?
                .canonicalize()?;
            let slots = host.slots.borrow();
            let workspace = slots
                .get(&self.project)
                .context("FORBIDDEN")?
                .registration
                .workspace
                .canonicalize()?;
            ensure!(path.starts_with(&workspace) && path.is_file(), "FORBIDDEN");
            input["trustedDocument"] = json!({"documentRef":reference,"path":path,"workspacePath":workspace,"projectId":fence["page"]["target"]["projectId"],"threadId":fence["page"]["target"]["threadId"]});
        }
        if method.ends_with(".command") && method != "browser.page.command" {
            input["captureGranted"] = json!(self.current(host, true).is_ok());
        }
        let result = host
            .browsers()
            .deployment()?
            .request_checked(method, &fence, &input, || {
                self.authorized(host, required)?;
                intent.verify(host, self, method, params, command)?;
                ensure!(self.state.borrow()["fence"] == fence, "STALE_GENERATION");
                Ok(())
            })
            .await?;
        self.authorized(host, required)?;
        if (method == "browser.page.command"
            || (method.ends_with(".command") && result["confirmed"] == true))
            && result["rejected"] == true
            && self.state.borrow()["fence"] == fence
        {
            self.change("blocked", "human", "ready");
            return Ok(json!({"error":{"code":result["reason"]}}));
        }
        if (pixels || method == "browser.select")
            && result["blocked"] == true
            && self.state.borrow()["fence"] == fence
        {
            self.change("blocked", "human", "ready");
            anyhow::bail!("CAPTURE_BLOCKED");
        }
        if method == "browser.session.open"
            && result["confirmed"] != true
            && result["cleanupConfirmed"] == true
            && self.state.borrow()["fence"] == fence
        {
            self.fail_cleaned();
            if result["rejected"] == true && result["reason"].is_string() {
                return Ok(json!({"error":{"code":result["reason"]},"state":self.snapshot()}));
            }
            anyhow::bail!("PROVIDER_LOST");
        }
        ensure!(
            result["confirmed"] == true && self.state.borrow()["fence"] == fence,
            "PROVIDER_LOST"
        );
        let mut extra = json!({});
        match method {
            "browser.page.command" => extra = self.commit_tabs(params, &result, &fence, "human")?,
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
            "browser.annotation.command"
            | "browser.transfer.command"
            | "browser.profile.command" => {
                let handler = match method {
                    "browser.annotation.command" => &annotation::FEATURE,
                    "browser.transfer.command" => &transfer::FEATURE,
                    _ => &profile::FEATURE,
                };
                ensure!(handler.enabled, "CAPABILITY_UNAVAILABLE");
                extra = (handler.handle)(host, self, params, &result).await?;
                ensure!(self.state.borrow()["fence"] == fence, "STALE_GENERATION");
                self.authorized(host, required)?;
                if method == "browser.profile.command"
                    && matches!(params["op"].as_str(), Some("devtools" | "standalone"))
                    && let Some(next) = result.get("next")
                {
                    let mut expected = fence.clone();
                    for key in ["pageGeneration", "documentGeneration", "controlEpoch"] {
                        expected[key] = json!(fence[key].as_u64().context("PROVIDER_LOST")? + 1);
                    }
                    ensure!(next == &expected, "PROVIDER_LOST");
                    self.document.take();
                    self.state.borrow_mut()["fence"] = expected;
                }
                self.change("control", "human", "ready");
                if let Some(event) = (handler.event)(&extra) {
                    self.emit(event);
                }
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
        let nested = &params["arguments"]["parameters"]["command"];
        let command = if params["arguments"]["operation"] == "command" {
            nested["method"].as_str()
        } else {
            None
        };
        let image = params["arguments"]["operation"] == "capture"
            || command == Some("screenshot")
            || command == Some("playwright") && nested["action"]["name"] == "elementScreenshot";
        let pixels = image
            || params["arguments"]["operation"] == "observe"
            || matches!(command, Some("snapshot" | "playwright" | "elementInfo"));
        let required = permissions(method, "", pixels);
        page.authorized(host, &required)?;
        ensure!(
            state["owner"] == "agent"
                && state["phase"] == "ready"
                && !page.executing.get()
                && !page.input_pending.get(),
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
        if !prepare && (args["operation"] != "describe" || approval.is_some()) {
            let approved = approval.as_ref().context("FORBIDDEN")?;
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
        let mut input = params.clone();
        if args["operation"] == "openDocument" {
            input["approvedDocument"] =
                transfer::tool_document(host, &page, args, approval.as_ref().map(|a| &a["plan"]))
                    .await?;
            page.validate(fence)?;
        }
        if args["operation"] == "newPage" || command == Some("newTab") {
            page.validate_tab(&json!({"op":"createTab"}))?;
        }
        let authorize = || {
            page.validate(fence)?;
            page.authorized(host, &required).map(|_| ())
        };
        // 接管先提升纪元再等在途输入排空。只允许已派发的原点击收回执，不能再发输入或返回观察数据。
        let settling_click = || {
            let state = page.snapshot();
            let mut expected = fence.clone();
            expected["controlEpoch"] = json!(fence["controlEpoch"].as_u64().unwrap() + 1);
            !prepare
                && args["operation"] == "act"
                && args["parameters"]["action"]["kind"] == "click"
                && state["phase"] == "draining"
                && state["owner"] == "transferring"
                && state["fence"] == expected
        };
        let mut result = self
            .deployment()?
            .exchange(method, fence, &input, authorize, || {
                if settling_click() {
                    page.authorized(host, &required).map(|_| ())
                } else {
                    authorize()
                }
            })
            .await?;
        let changed = result
            .as_object_mut()
            .and_then(|map| map.remove("documentChanged"))
            == Some(json!(true));
        page.authorized(host, &required)?;
        // 已派发的调用可以结算原 Core 请求，但迟到的计划和页面变化不能写入接管后的代际。
        if settling_click() {
            ensure!(!changed && result["success"] == true, "PROVIDER_LOST");
            let content = &result["contentItems"][0];
            ensure!(content["type"] == "inputText", "PROVIDER_LOST");
            let receipt: Value =
                serde_json::from_str(content["text"].as_str().context("PROVIDER_LOST")?)?;
            ensure!(
                receipt["dispatch"] == "confirmed" && receipt["pageId"] == fence["page"]["pageId"],
                "PROVIDER_LOST"
            );
            return Ok(
                json!({"success":true,"contentItems":[{"type":"inputText","text":json!({"pageId":receipt["pageId"],"dispatch":"confirmed"}).to_string()}]}),
            );
        }
        page.validate(fence)?;
        if !prepare && image && result.get("bytes").is_some() {
            let media = page.media(host, "item/tool/call", params, &result).await?;
            page.authorized(host, &required)?;
            page.validate(fence)?;
            let text = json!({"pageId":fence["page"]["pageId"],"observationId":media["captureId"],"width":media["width"],"height":media["height"]});
            result = json!({"success":true,"contentItems":[
                {"type":"inputText","text":text.to_string()},
                {"type":"arealMedia","modality":"image","media":{"uri":media["mediaRef"],"mimeType":"image/png","sizeBytes":media["sizeBytes"]}}
            ]});
        }
        if !prepare && result["success"] == true {
            let tab_id = nested.get("tabId").unwrap_or(&fence["page"]["pageId"]);
            let action = match command {
                Some("newTab") => Some(json!({"op":"createTab"})),
                Some("activateTab" | "claimTab") => {
                    Some(json!({"op":"selectPage","pageId":tab_id}))
                }
                Some("browserViewportSet" | "browserViewportReset") => {
                    Some(json!({"op":"setViewport"}))
                }
                Some("close") => Some(json!({"op":"closeTab","pageId":tab_id})),
                Some("closeSession") if nested["closeTabs"] == true => {
                    Some(json!({"op":"closeSession"}))
                }
                Some("closeSession") => Some(json!({"op":"release"})),
                Some("finalizeTabs") => Some(json!({"op":"finalizeTabs","keep":nested["keep"]})),
                _ if args["operation"] == "newPage" => Some(json!({"op":"createTab"})),
                _ => None,
            };
            if let Some(action) = action {
                let mut tabs = result
                    .as_object_mut()
                    .context("PROVIDER_LOST")?
                    .remove("tabs")
                    .context("PROVIDER_LOST")?;
                if result["closed"] == true {
                    ensure!(result["cleanupConfirmed"] == true, "PROVIDER_LOST");
                    tabs["cleanupConfirmed"] = json!(true);
                    for key in ["closed", "cleanupConfirmed"] {
                        result.as_object_mut().unwrap().remove(key);
                    }
                }
                page.commit_tabs(
                    &action,
                    &tabs,
                    fence,
                    if action["op"] == "release" {
                        "human"
                    } else {
                        "agent"
                    },
                )?;
                if page.snapshot()["cleanupConfirmed"] == true {
                    self.remove(&page);
                }
            }
        }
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
