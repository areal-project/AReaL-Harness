use super::*;

pub(super) static FEATURE: Feature = Feature {
    enabled: true,
    validate: |params| match params["op"].as_str() {
        Some("status" | "clearCache" | "clearAll" | "external" | "devtools" | "standalone") => {
            Ok(())
        }
        // 已退役。保留协议分支只为确定性拒绝旧客户端，绝不探测个人浏览器数据。
        Some("importChrome") => anyhow::bail!("CAPABILITY_UNAVAILABLE"),
        _ => anyhow::bail!("INVALID_PARAMS"),
    },
    handle: |_, page, params, result| {
        Box::pin(async move {
            ensure!(
                page.authority.device.is_none() && page.authority.remote.is_none(),
                "FORBIDDEN"
            );
            ensure!(
                page.snapshot()["fence"] == params["fence"],
                "STALE_GENERATION"
            );
            page.plan.take();
            page.capture.take();
            page.selection.take();
            page_result(params, result)
        })
    },
    event: |_| None,
};

fn page_result(params: &Value, result: &Value) -> Result<Value> {
    let mut extra = json!({"method":"browser.profile.command","op":params["op"]});
    match params["op"].as_str() {
        Some("external") => {
            let raw = result["webUrl"].as_str().context("FORBIDDEN")?;
            let url = url::Url::parse(raw).map_err(|_| anyhow::anyhow!("FORBIDDEN"))?;
            ensure!(
                raw.len() <= 8192
                    && url.as_str() == raw
                    && matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none(),
                "FORBIDDEN"
            );
            extra["webUrl"] = json!(raw);
        }
        Some("standalone") => ensure!(result["standalone"] == true, "FORBIDDEN"),
        Some("devtools") => ensure!(result["devtools"] == true, "FORBIDDEN"),
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    Ok(extra)
}

impl BrowserService {
    // 旧的工作区资料无法证明属于哪个项目和主体。新增绑定、切换默认项目都不能改变分区。
    pub(super) fn profile_domain(project: &str, principal: &str) -> Result<String> {
        Ok(areal_local_service::storage::digest(&serde_json::to_vec(
            &(project, principal),
        )?))
    }

    pub async fn profile_request(
        &self,
        principal: &str,
        request: &Value,
        target: &Value,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        authorize()?;
        let project = id(&target["workspaceId"])?;
        let profile = self.subject_profile(project, principal);
        let provider = self.deployment()?;
        let mut input = request["params"].clone();
        if provider.bundled.is_some() {
            input["profileDomain"] = json!(Self::profile_domain(project, principal)?);
        }
        let params = &input;
        if params["op"] == "status" {
            let mut busy = true;
            if profile.exclusive.try_lock().is_ok() {
                let result = provider
                    .request_checked("browser.profile.query", target, params, &authorize)
                    .await?;
                authorize()?;
                let _lock = profile
                    .exclusive
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("CONTROL_BUSY"))?;
                let generation = result["profileGeneration"]
                    .as_u64()
                    .filter(|g| (profile.generation.get()..=9007199254740991).contains(g))
                    .context("STALE_GENERATION")?;
                busy = result["busy"].as_bool().context("PROVIDER_LOST")?;
                profile.generation.set(generation);
            }
            return Ok(
                json!({"op":"status","target":target,"profileGeneration":profile.generation.get(),"busy":busy}),
            );
        }
        let previous = profile.generation.get();
        ensure!(
            matches!(params["op"].as_str(), Some("clearCache" | "clearAll"))
                && params["expectedProfileGeneration"] == previous
                && previous < 9007199254740991,
            "STALE_GENERATION"
        );
        let users: Vec<_> = self
            .pages
            .borrow()
            .values()
            .filter(|p| {
                p.project == project
                    && p.principal == principal
                    && p.snapshot()["cleanupConfirmed"] != true
            })
            .cloned()
            .collect();
        // 任一页清理中途失败、超时或鉴权失效时，其余已进入 closing 的页必须转为 failed，避免被 closing 永久卡死。
        struct FailClosing(Vec<Rc<Page>>);
        impl Drop for FailClosing {
            fn drop(&mut self) {
                for page in &self.0 {
                    if page.snapshot()["phase"] == "closing" {
                        page.fail();
                    }
                }
            }
        }
        let closing = FailClosing(users);
        for page in &closing.0 {
            page.begin("browser.close");
        }
        for page in &closing.0 {
            if page.busy() {
                tokio::time::timeout(Duration::from_secs(12), page.drained.notified()).await?;
            }
            authorize()?;
            ensure!(!page.busy(), "CONTROL_BUSY");
            let fence = page.snapshot()["fence"].clone();
            let params = json!({});
            let close = || provider.request_checked("browser.close", &fence, &params, &authorize);
            // 监督端按原会话保存退出确认。仅断线时按同一代次再核对一次，绝不重发资料清理。
            let mut result = close().await;
            if result.is_err() && page.snapshot()["fence"] == fence {
                authorize()?;
                result = close().await;
            }
            authorize()?;
            ensure!(page.snapshot()["fence"] == fence, "STALE_GENERATION");
            if !result.is_ok_and(|r| r["confirmed"] == true && r["cleanupConfirmed"] == true) {
                page.fail();
                anyhow::bail!("PROVIDER_LOST");
            }
            {
                let mut state = page.state.borrow_mut();
                state["revision"] =
                    json!(state["revision"].as_u64().context("INVALID_PARAMS")? + 1);
                state["phase"] = json!("closed");
                state["owner"] = json!("closed");
                state["cleanupConfirmed"] = json!(true);
                page.emit(json!({"state":*state,"cause":"closed"}));
            }
            self.remove(page);
        }
        authorize()?;
        let result = provider
            .request_checked("browser.profile.command", target, params, &authorize)
            .await?;
        authorize()?;
        ensure!(
            result["confirmed"] == true
                && result["busy"] == false
                && result["op"] == params["op"]
                && result["profileGeneration"] == previous + 1,
            "PROVIDER_LOST"
        );
        Ok(
            json!({"method":"browser.profile.command","op":params["op"],"target":target,"previousProfileGeneration":previous,"profileGeneration":previous+1,"completed":true}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_workspace_has_distinct_profile_domains_and_counters() {
        let root = tempfile::tempdir().unwrap();
        let host = crate::server::schedules::tests::fixture(root.path());
        let domain =
            |project, principal| BrowserService::profile_domain(project, principal).unwrap();
        let desktop = domain("project", "local-desktop");
        let paired = domain("project", "browser-device");
        assert_ne!(paired, desktop);
        let service = host.browsers();
        let local = service.profile("project");
        let device = service.subject_profile("project", "browser-device");
        local.generation.set(2);
        assert_eq!(device.generation.get(), 1);
        assert_ne!(local.id, device.id);
        assert_ne!(desktop, domain("alias", "local-desktop"));
        assert_ne!(paired, domain("alias", "browser-device"));
    }
    #[test]
    fn browser_profile_retired_import_and_verified_external() {
        assert!((FEATURE.validate)(&json!({"op":"importChrome"})).is_err());
        let params = json!({"op":"external"});
        for raw in [
            "file:///tmp/file",
            "javascript:alert(1)",
            "https://u:p@example.org/",
            "devtools://devtools/",
        ] {
            assert!(page_result(&params, &json!({"webUrl":raw})).is_err());
        }
        assert_eq!(
            page_result(&params, &json!({"webUrl":"https://example.org/"})).unwrap()["webUrl"],
            "https://example.org/"
        );
        assert!(page_result(&json!({"op":"standalone"}), &json!({"devtools":true})).is_err());
        assert!(page_result(&json!({"op":"devtools"}), &json!({})).is_err());
    }

    #[tokio::test]
    async fn browser_profile_drain_clear_and_manage_recovery() {
        tokio::task::LocalSet::new()
            .run_until(profile_journey())
            .await;
    }

    async fn profile_journey() {
        use areal_local_service::storage;
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(crate::server::schedules::tests::fixture(root.path()));
        let dir = host.home.join("host");
        let provider = uuid();
        let generation = &host.identity.generation;
        let listener = tokio::net::UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
        storage::write(
            &dir.join("browser-candidate.json"),
            &json!({"projectId":"project","generation":provider,"principal":"local-desktop"}),
        )
        .unwrap();
        host.browsers().init(&host);
        let connection = uuid();
        let mut session =
            gateway_owner::LocalSession::new(host.clone(), connection.clone()).unwrap();
        let method = "browser.profile.command";
        let _client =
            host.browsers()
                .connect(&connection, false, vec![method, "browser.profile.query"]);
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.state = "ready".into();
            slot.service=Some(serde_json::from_value(json!({
                "protocolVersion":1,"serviceId":"fixture","generation":"service",
                "workspace":slot.registration.workspace,"dataDir":slot.registration.data_dir,
                "configFingerprint":"fixture","owner":host.owner(),"endpoint":"ws://127.0.0.1:1/",
                "webUrl":"","authFile":"/tmp/auth","logFile":"/tmp/log","hostPid":1,"corePid":2,"state":"ready"
            })).unwrap());
        }
        let profile = host.browsers().profile("project");
        let context = json!({"projectId":"project","serviceGeneration":"service","gatewayGeneration":generation,"grantRevision":0});
        let target = json!({"projectId":"project","serviceGeneration":"service","workspaceId":"project","providerGeneration":provider,"profileId":profile.id});
        let params = json!({"op":"clearCache","projectId":"project","serviceGeneration":"service","profileId":profile.id,"expectedProfileGeneration":1});
        let command = uuid();
        let request =
            json!({"method":method,"id":"1","context":context,"commandId":command,"params":params});
        let grant = |manage: bool| {
            storage::write(&dir.join("browser-grant.json"),&json!({"principal":"local-desktop","hostGeneration":generation,"providerGeneration":provider,"target":target,"view":true,"browse":true,"manage":manage,"intent":{"commandId":command,"method":method,"params":params}})).unwrap();
        };
        let page=host.browsers().reserve("local-desktop","project","lease".into(),Authority::default(),&json!({"target":{"projectId":"project","serviceGeneration":"service","threadId":"thread"}})).unwrap();
        grant(false);
        assert!(session.request(&request).await.is_err());
        storage::write(&dir.join("browser-grant.json"),&json!({"principal":"local-desktop","hostGeneration":generation,"providerGeneration":provider,"target":{"projectId":"project","serviceGeneration":"service"},"view":true})).unwrap();
        let provider = provider.clone();
        let policy = dir.join("browser-grant.json");
        let provider_task = tokio::task::spawn_local(async move {
            for (name, result) in [
                (
                    "browser.profile.query",
                    json!({"profileGeneration":1,"busy":true}),
                ),
                (
                    "browser.close",
                    json!({"cleanupConfirmed":true,"confirmed":true}),
                ),
                (
                    "browser.profile.command",
                    json!({"profileGeneration":2,"confirmed":true,"busy":false,"op":"clearCache"}),
                ),
                (
                    method,
                    json!({"profileGeneration":3,"confirmed":true,"busy":false,"op":"clearAll"}),
                ),
            ] {
                loop {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut reader = tokio::io::BufReader::new(stream);
                    let Some(input) = crate::wire::read(&mut reader).await.unwrap() else {
                        continue;
                    };
                    assert_eq!(input["method"], name);
                    if result["op"] == "clearAll" {
                        assert_eq!(input["params"]["op"], "clearAll");
                        let mut grant: Value =
                            serde_json::from_slice(&std::fs::read(&policy).unwrap()).unwrap();
                        assert_eq!(grant["manage"], true);
                        grant["manage"] = json!(false);
                        storage::write(&policy, &grant).unwrap();
                    }
                    crate::wire::write(reader.get_mut(),&json!({"id":input["id"],"generation":provider,"fence":input["fence"],"result":result})).await.unwrap();
                    break;
                }
            }
            listener
        });
        let status=session.request(&json!({"id":"2","method":"browser.profile.query","context":context,"params":{"op":"status","projectId":"project","serviceGeneration":"service"}})).await.unwrap();
        assert_eq!(
            status,
            json!({"target":target,"profileGeneration":1,"busy":true,"op":"status"})
        );
        grant(true);
        page.executing.set(true);
        let draining = page.clone();
        let mut changes = page.updates.subscribe();
        let drain = tokio::task::spawn_local(async move {
            let update = changes.recv().await.unwrap();
            assert_eq!(update["state"]["phase"], "closing");
            assert!(draining.executing.replace(false));
            draining.drained.notify_waiters();
        });
        let result = session.request(&request).await.unwrap();
        drain.await.unwrap();
        assert_eq!(page.snapshot()["cleanupConfirmed"], true);
        // 生成的 clearCache 类型同时约束了方法、操作、受理状态和封闭字段集合。
        let receipt: areal_protocol::host::BrowserProfileCommandResultVariant1 =
            serde_json::from_value(result.clone()).unwrap();
        assert_eq!(receipt.command_id, command);
        assert_eq!(json!(receipt.target), target);
        assert_eq!(receipt.previous_profile_generation, 1);
        assert_eq!(receipt.profile_generation, 2);
        assert!(receipt.completed && !receipt.submission_unknown);
        let read = json!({"id":"3","method":"command.read","context":context,"params":{"commandId":command}});
        assert_eq!(
            session.request(&read).await.unwrap()["browserResult"],
            result
        );
        assert_eq!(session.request(&request).await.unwrap(), result);
        grant(false);
        assert!(session.request(&read).await.is_err());
        assert!(session.request(&request).await.is_err());

        // 仅撤 manage。即使执行方已经返回成功，原连接也不能提交、读回或重放这次清理。
        let mut second = request.clone();
        let key = uuid();
        second["commandId"] = json!(key);
        second["params"]["op"] = json!("clearAll");
        second["params"]["expectedProfileGeneration"] = json!(2);
        storage::write(&dir.join("browser-grant.json"),&json!({"principal":"local-desktop","hostGeneration":generation,"providerGeneration":target["providerGeneration"],"target":target,"view":true,"browse":true,"manage":true,"intent":{"commandId":key,"method":method,"params":second["params"]}})).unwrap();
        assert!(session.request(&second).await.is_err());
        let _listener = tokio::time::timeout(Duration::from_secs(2), provider_task)
            .await
            .unwrap()
            .unwrap();
        let read =
            json!({"id":"4","method":"command.read","context":context,"params":{"commandId":key}});
        assert!(session.request(&read).await.is_err());
        assert!(session.request(&second).await.is_err());
        assert_eq!(profile.generation.get(), 2);
    }
}
