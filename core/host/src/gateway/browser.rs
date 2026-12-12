use super::*;
use crate::server::browser_service::{id, uuid, validate_uuid};
use areal_protocol::host as protocol;

fn validate(method: &str, params: &Value) -> Result<()> {
    fn parse<T: serde::de::DeserializeOwned>(params: &Value) -> Result<T> {
        serde_json::from_value(params.clone()).map_err(|_| fail("INVALID_PARAMS"))
    }
    match method {
        "browser.session.open" => {
            let p = parse::<protocol::BrowserSessionOpenParams>(params)?;
            ensure!(
                (1..=4096).contains(&p.viewport.width)
                    && (1..=4096).contains(&p.viewport.height)
                    && (0.5..=4.).contains(&p.viewport.scale),
                "LIMIT_EXCEEDED"
            );
            if let Some(url) = p.initial_url {
                ensure!(!url.is_empty() && url.len() <= 8192, "LIMIT_EXCEEDED");
                ensure!(
                    url == "about:blank"
                        || url::Url::parse(&url).is_ok_and(|u| matches!(
                            u.scheme(),
                            "http" | "https"
                        ) && u.username().is_empty()
                            && u.password().is_none()),
                    "FORBIDDEN"
                );
            }
        }
        "browser.session.subscribe" => {
            let p = parse::<protocol::BrowserSessionSubscribeParams>(params)?;
            ensure!(
                p.max_fps.is_none_or(|v| (1..=10).contains(&v)),
                "LIMIT_EXCEEDED"
            );
        }
        "browser.control.take" => {
            parse::<protocol::BrowserControlTakeParams>(params)?;
        }
        "browser.control.release" => {
            parse::<protocol::BrowserControlReleaseParams>(params)?;
        }
        "browser.capture" => {
            parse::<protocol::BrowserCaptureParams>(params)?;
        }
        "browser.select" => {
            parse::<protocol::BrowserSelectParams>(params)?;
        }
        "browser.check" => {
            parse::<protocol::BrowserCheckParams>(params)?;
        }
        "browser.close" => {
            parse::<protocol::BrowserCloseParams>(params)?;
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    ensure!(
        params.get("userIntent").is_none_or(|v| v == true),
        "INVALID_PARAMS"
    );
    for key in ["captureId", "selectionId"] {
        if let Some(value) = params.get(key) {
            validate_uuid(value)?;
        }
    }
    Ok(())
}
impl Session {
    pub(super) async fn browser_request(&mut self, method: &str, request: &Value) -> Result<Value> {
        let service = self.host.browsers();
        let (frames, subscriptions) = service.client(&self.connection).context("FORBIDDEN")?;
        let params = &request["params"];
        validate(method, params)?;
        let ctx = &request["context"];
        let _: protocol::BrowserContext =
            serde_json::from_value(ctx.clone()).map_err(|_| fail("INVALID_PARAMS"))?;
        let alias = id(&ctx["projectId"])?;
        let generation = id(&ctx["serviceGeneration"])?;
        id(&ctx["gatewayGeneration"])?;
        let write = !matches!(method, "browser.session.subscribe" | "browser.check");
        ensure!(
            request.get("commandId").is_some() == write,
            "INVALID_PARAMS"
        );
        ensure!(
            ctx["gatewayGeneration"] == self.generation
                && ctx["grantRevision"] == self.grant["revision"]
                && ctx["grantRevision"]
                    .as_u64()
                    .is_some_and(|v| v <= 9007199254740991),
            "STALE_GENERATION"
        );
        let page_ref = if method == "browser.session.subscribe" {
            &params["page"]
        } else {
            &params["fence"]["page"]
        };
        let open = method == "browser.session.open";
        let target = if open {
            &params["target"]
        } else {
            &page_ref["target"]
        };
        ensure!(
            target["projectId"] == alias && target["serviceGeneration"] == generation,
            "FORBIDDEN"
        );
        let thread = id(&target["threadId"])?;
        let project = self.project_id(alias)?;
        let pixels = params["frames"] == true || method == "browser.capture";
        let authorize = || -> Result<Value> {
            self.host.admission()?;
            self.authorize(Some(alias), "observe")?;
            if write {
                self.authorize(Some(alias), "submit")?;
            }
            ensure!(
                self.project(alias)? == (project.clone(), generation.to_string()),
                "STALE_GENERATION"
            );
            let grant = service
                .deployment()?
                .permit(&self.host, &self.peer, &project, target, pixels)?;
            ensure!(!write || grant["browse"] == true, "FORBIDDEN");
            Ok(grant)
        };
        authorize()?;
        if !open {
            validate_uuid(&page_ref["sessionId"])?;
            validate_uuid(&page_ref["providerGeneration"])?;
            if method != "browser.session.subscribe" {
                for key in ["controlEpoch", "pageGeneration", "documentGeneration"] {
                    ensure!(
                        params["fence"][key]
                            .as_u64()
                            .is_some_and(|n| n <= 9007199254740991),
                        "INVALID_PARAMS"
                    );
                }
            }
        }
        let command = if write {
            validate_uuid(&request["commandId"])?
        } else {
            ""
        };
        let digest = areal_local_service::storage::digest(
            json!([
                method,
                params,
                ctx,
                self.host.identity.generation,
                project,
                service.deployment()?.generation
            ])
            .to_string()
            .as_bytes(),
        );
        let replay = || -> Result<Option<Value>> {
            if write && let Some(record) = self.command_record(alias, command)? {
                ensure!(
                    record["remote"]["method"] == method
                        && record["remote"]["semanticDigest"] == digest,
                    "ID_CONFLICT"
                );
                return Ok(Some(
                    record
                        .get("browserResult")
                        .cloned()
                        .unwrap_or_else(|| Self::command_ack(command, "unknown")),
                ));
            }
            Ok(None)
        };
        if let Some(result) = replay()? {
            return Ok(result);
        }
        let intent = || -> Result<()> {
            let grant = authorize()?;
            if open || params["userIntent"] == true {
                ensure!(
                    grant["intent"]["commandId"] == command
                        && grant["intent"]["method"] == method
                        && grant["intent"]["params"] == *params,
                    "FORBIDDEN"
                );
            }
            Ok(())
        };
        intent()?;
        let page = if open {
            let connections = &self.host.schedules.connections;
            let lease = connections
                .frontend_browser_lease(&self.host, &self.source_id, &project)
                .await?
                .context("PROVIDER_LOST")?;
            let response = connections
                .workbench_request(
                    &self.host,
                    &project,
                    &lease,
                    "thread/read",
                    json!({"threadId":thread,"includeTurns":false}),
                )
                .await?;
            let state = &response["result"]["thread"];
            ensure!(
                state["id"] == thread
                    && state["desktop"]["archived"] != true
                    && state["conversation"]["policy"]["kind"] != "sideReadOnlyV1",
                "FORBIDDEN"
            );
            authorize()?;
            if let Some(result) = replay()? {
                return Ok(result);
            }
            intent()?;
            let authority = crate::server::browser_service::Authority {
                device: self.browser_device.clone(),
                remote: (!self.local).then(|| {
                    (
                        self.generation.clone(),
                        self.grant["revision"].clone(),
                        self.kind,
                        self.transport.clone(),
                    )
                }),
            };
            service.reserve(&self.peer, &project, lease, authority, params)?
        } else {
            let page = service.lookup(page_ref, &self.peer, &project)?;
            page.current(&self.host, pixels)?;
            if method == "browser.session.subscribe" {
                return subscriptions.borrow_mut().open(page, params, frames);
            }
            let fence = &params["fence"];
            page.validate(fence)?;
            let state = page.snapshot();
            let rect = page.geometry(params)?;
            if method == "browser.check" {
                if let Some(rect) = rect {
                    let checked = service.deployment()?.request(method, fence, params).await?;
                    authorize()?;
                    page.validate(fence)?;
                    if checked["rect"] == rect {
                        return Ok(json!({"fence":fence,"valid":true,"rect":rect}));
                    }
                    return Ok(json!({"fence":fence,"valid":false,"reason":"changed"}));
                }
                return Ok(json!({"fence":fence,"valid":false,"reason":"missing"}));
            }
            ensure!(
                params.get("selectionId").is_none() || rect.is_some(),
                "CAPTURE_BLOCKED"
            );
            match method {
                "browser.control.take" => ensure!(state["owner"] == "agent", "CONTROL_BUSY"),
                "browser.close" => {}
                _ => ensure!(state["owner"] == "human", "FORBIDDEN"),
            }
            page
        };
        let record = json!({"method":method,"operationId":uuid(),"params":{},"threadId":thread,"remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":alias,"commandId":command,"method":method,"capability":"submit","admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":target}});
        let admission = (|| -> Result<()> {
            let (revision, snapshot) = self.host.journal.native_snapshot(&project)?;
            self.host
                .journal
                .native_admit(&project, revision, snapshot, record.clone(), false)
        })();
        if let Err(error) = admission {
            if open {
                service.remove(&page)
            }
            return Err(error);
        }
        page.begin(method);
        let pending = page.busy();
        let host = self.host.clone();
        let operation = method.to_owned();
        let input = params.clone();
        let key = command.to_owned();
        let scope = project.clone();
        // 断开客户端不能取消已经持久准入的操作。未证实的请求不再派发。
        let task = tokio::task::spawn_local(async move {
            let result = page.perform(&host, &operation, &input, &key).await;
            let mut value = match result {
                Ok(extra) => {
                    let mut a = Self::command_ack(&key, "accepted");
                    a.as_object_mut()
                        .unwrap()
                        .extend(extra.as_object().unwrap().clone());
                    a
                }
                Err(e)
                    if e.to_string() == "CAPTURE_BLOCKED"
                        && page.snapshot()["phase"] == "ready" =>
                {
                    let mut a = Self::command_ack(&key, "rejected");
                    a["error"] = json!({"code":"CAPTURE_BLOCKED"});
                    a["state"] = page.snapshot();
                    a
                }
                Err(_) => {
                    page.fail();
                    Self::command_ack(&key, "unknown")
                }
            };
            let mut outcome = record.clone();
            if value["admissionState"] == "accepted" {
                outcome["admissionState"] = json!("accepted");
            } else if value["admissionState"] == "rejected" {
                outcome["admissionState"] = json!("rejected");
            } else {
                value["error"] = json!({"code":"PROVIDER_LOST"});
            }
            outcome["browserResult"] = value.clone();
            host.journal.native_finish(&scope, &record, Some(outcome))?;
            Ok::<_, anyhow::Error>(value)
        });
        if pending {
            return Ok(Self::command_ack(command, "pending"));
        }
        let result = task.await??;
        authorize()?;
        Ok(result)
    }
}

impl gateway_owner::LocalSession {
    pub(in crate::server) async fn unix_browser(&mut self, request: crate::wire::Request) -> Value {
        let mut params = request.params;
        let mut body = json!({"method":request.method,"id":request.id});
        if let Some(map) = params.as_object_mut() {
            for k in ["context", "commandId"] {
                if let Some(v) = map.remove(k) {
                    body[k] = v;
                }
            }
        }
        body["params"] = params;
        match self.request(&body).await {
            Ok(result) => json!({"version":1,"id":request.id,"result":result}),
            Err(error) => {
                json!({"version":1,"id":request.id,"error":{"code":error_code(&error.to_string())}})
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_input_rejects_extra_fields_and_resource_overflow() {
        let mut p = json!({"target":{"projectId":"p","threadId":"t","serviceGeneration":"s"},"viewport":{"width":800,"height":600,"scale":1}});
        assert!(validate("browser.session.open", &p).is_ok());
        p["principal"] = json!("owner");
        assert!(validate("browser.session.open", &p).is_err());
        p.as_object_mut().unwrap().remove("principal");
        p["viewport"]["height"] = json!(4097);
        assert!(validate("browser.session.open", &p).is_err());
        p["viewport"]["height"] = json!(600);
        p["initialUrl"] = json!("界".repeat(3000));
        assert!(validate("browser.session.open", &p).is_err());
    }
}
