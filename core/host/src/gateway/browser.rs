use super::*;
use crate::server::browser_service::{
    Permission, Permissions, feature, id, is_read, permissions, request_permissions, uuid,
    validate_uuid,
};
use areal_protocol::host as protocol;

const EXTENSIONS: [(&str, &str); 4] = [
    ("browser.page.", "browserPageV1"),
    ("browser.annotation.", "browserAnnotationV1"),
    ("browser.transfer.", "browserTransferV1"),
    ("browser.profile.", "browserProfileV1"),
];
// 每组只有在执行器与授权检查都就绪后才允许开启。
fn enabled(group: &str) -> bool {
    group == "browserPageV1" || feature(group).is_some_and(|f| f.enabled)
}
fn extension(method: &str) -> Option<&'static str> {
    EXTENSIONS
        .iter()
        .find_map(|(prefix, group)| method.starts_with(prefix).then_some(*group))
}
impl gateway_owner::LocalSession {
    pub(in crate::server) fn browser_extension(name: &str) -> bool {
        EXTENSIONS.iter().any(|(_, group)| *group == name)
    }
    pub(in crate::server) fn browser_groups(methods: &[&str]) -> Vec<&'static str> {
        EXTENSIONS
            .iter()
            .filter_map(|(prefix, group)| {
                methods
                    .iter()
                    .any(|m| m.starts_with(prefix))
                    .then_some(*group)
            })
            .collect()
    }
    pub(in crate::server) fn browser_methods(
        offered: impl Fn(&str) -> bool,
        read: bool,
        write: bool,
    ) -> Vec<&'static str> {
        BROWSER_METHODS
            .iter()
            .copied()
            .filter(|m| {
                read && (write || is_read(m))
                    && offered("browserServiceV1")
                    && extension(m).is_none_or(|group| offered(group) && enabled(group))
            })
            .collect()
    }
}

fn check_digest(remote: &Value, method: &str, digest: &str) -> Result<()> {
    ensure!(
        remote["method"] == method && remote["semanticDigest"] == digest,
        "ID_CONFLICT"
    );
    Ok(())
}

fn record_policy(row: &Value, project: &str) -> Result<Permissions> {
    let remote = &row["remote"];
    let method = id(&remote["method"])?;
    ensure!(
        BROWSER_METHODS.contains(&method) && !is_read(method),
        "FORBIDDEN"
    );
    let extended = extension(method).is_some();
    if !extended && remote.get("op").is_none() && remote.get("required_permissions").is_none() {
        return Ok(permissions(method, method, false));
    }
    let op = id(&remote["op"])?;
    let mut required: Permissions = serde_json::from_value(remote["required_permissions"].clone())
        .map_err(|_| fail("FORBIDDEN"))?;
    required.extend(permissions(method, op, false));
    let identity = &remote["target_identity"];
    let target = &remote["target"];
    ensure!(
        identity["workspaceId"] == project
            && identity["target"] == *target
            && remote["projectId"] == target["projectId"],
        "FORBIDDEN"
    );
    validate_uuid(&identity["providerGeneration"])?;
    if !extended {
        ensure!(
            op == method || (method == "browser.select" && matches!(op, "pick" | "cancel")),
            "FORBIDDEN"
        );
    }
    let result = &row["browserResult"];
    if !result.is_null() {
        ensure!(result["commandId"] == remote["commandId"], "FORBIDDEN");
        if extended {
            let valid = match method {
                "browser.page.command" => {
                    serde_json::from_value::<protocol::BrowserPageCommandResult>(result.clone())
                        .is_ok()
                }
                "browser.annotation.command" => serde_json::from_value::<
                    protocol::BrowserAnnotationCommandResult,
                >(result.clone())
                .is_ok(),
                "browser.transfer.command" => {
                    serde_json::from_value::<protocol::BrowserTransferCommandResult>(result.clone())
                        .is_ok()
                }
                "browser.profile.command" => {
                    serde_json::from_value::<protocol::BrowserProfileCommandResult>(result.clone())
                        .is_ok()
                }
                _ => false,
            };
            ensure!(valid, "FORBIDDEN");
        }
        if extended && result["admissionState"] == "accepted" {
            ensure!(
                result["method"] == method
                    && result["op"] == op
                    && Session::command_ack(validate_uuid(&remote["commandId"])?, "accepted")
                        .as_object()
                        .unwrap()
                        .iter()
                        .all(|(key, value)| result[key] == *value),
                "FORBIDDEN"
            );
        }
        if result.get("mediaRef").is_some() {
            required.insert(Permission::Capture);
        }
    }
    if matches!(op, "clearCache" | "clearAll" | "importChrome") {
        ensure!(
            method == "browser.profile.command"
                && target["workspaceId"] == project
                && target["providerGeneration"] == identity["providerGeneration"],
            "FORBIDDEN"
        );
        validate_uuid(&target["profileId"])?;
        let previous = identity["expectedProfileGeneration"]
            .as_u64()
            .filter(|n| *n < 9007199254740991)
            .context("FORBIDDEN")?;
        if result["admissionState"] == "accepted" {
            ensure!(
                result["completed"] == true
                    && result["target"] == *target
                    && result["previousProfileGeneration"] == previous
                    && result["profileGeneration"] == previous + 1,
                "FORBIDDEN"
            );
        }
    } else {
        let page = &identity["fence"]["page"];
        ensure!(
            page["target"] == *target
                && page["providerGeneration"] == identity["providerGeneration"],
            "FORBIDDEN"
        );
        if let Some(state) = result.get("state") {
            let selected = &state["fence"]["page"];
            if matches!(op, "selectPage" | "closeTab" | "createTab") {
                let tabs = result["pages"].as_array().context("FORBIDDEN")?;
                ensure!(
                    tabs.iter().chain([selected]).all(|p| p["target"] == *target
                        && p["sessionId"] == page["sessionId"]
                        && p["providerGeneration"] == page["providerGeneration"])
                        && (tabs.contains(selected)
                            || (tabs.is_empty()
                                && op == "closeTab"
                                && state["cleanupConfirmed"] == true))
                        && (op != "selectPage" || selected["pageId"] == identity["pageId"]),
                    "FORBIDDEN"
                );
            } else {
                ensure!(selected == page, "FORBIDDEN");
            }
        }
    }
    Ok(required)
}

fn target_identity(
    project: &str,
    target: &Value,
    provider: uuid::Uuid,
    fence: &Value,
    params: &Value,
) -> Value {
    let mut identity = json!({"workspaceId":project,"target":target,"providerGeneration":provider});
    if !fence.is_null() {
        identity["fence"] = fence.clone();
    }
    for key in [
        "expectedProfileGeneration",
        "captureId",
        "selectionId",
        "trialId",
        "pageId",
        "frameId",
        "downloadId",
        "revision",
    ] {
        if let Some(value) = params.get(key) {
            identity[key] = value.clone();
        }
    }
    identity
}

impl Session {
    fn browser_authority(&self) -> crate::server::browser_service::Authority {
        crate::server::browser_service::Authority {
            desktop: self
                .host
                .browsers()
                .client(&self.connection)
                .and_then(|client| client.desktop),
            device: self.browser_device.clone(),
            remote: (!self.local).then(|| {
                (
                    self.generation.clone(),
                    self.grant["revision"].clone(),
                    self.kind,
                    self.transport.clone(),
                )
            }),
        }
    }
    async fn admit_browser(&self, alias: &str, project: &str, record: &Value) -> Result<()> {
        self.authorize_browser_record(alias, record)?;
        self.host
            .journal
            .native_admit(project, record.clone(), false)
            .await
    }
    async fn finish_browser(
        host: &Host,
        scope: &str,
        record: &Value,
        mut value: Value,
    ) -> Result<Value> {
        let mut outcome = record.clone();
        if value["admissionState"] == "accepted" {
            outcome["admissionState"] = json!("accepted");
        } else if value["admissionState"] == "rejected" {
            outcome["admissionState"] = json!("rejected");
        } else {
            value["error"] = json!({"code":"PROVIDER_LOST"});
        }
        outcome["browserResult"] = value.clone();
        host.journal
            .native_finish(scope, record, Some(outcome))
            .await?;
        Ok(value)
    }

    async fn profile_request(
        &self,
        request: &Value,
        project: &str,
        required: Permissions,
        digest: &str,
    ) -> Result<Value> {
        let params = &request["params"];
        let alias = id(&params["projectId"])?;
        let service = self.host.browsers();
        let profile = service.subject_profile(project, &self.peer);
        let authority = self.browser_authority();
        let deployment = service.deployment()?;
        let target = json!({"projectId":alias,"serviceGeneration":params["serviceGeneration"],"workspaceId":project,"providerGeneration":deployment.generation,"profileId":profile.id});
        let authorize = || {
            self.host.admission()?;
            self.browser_access(alias, &required)?;
            ensure!(
                self.project(alias)?
                    == (
                        project.to_owned(),
                        id(&params["serviceGeneration"])?.to_owned()
                    ),
                "STALE_GENERATION"
            );
            // 首次查询尚无 profileId，候选授权只绑定项目和服务代次。写入必须绑定完整目标。
            let scope = json!({"projectId":alias,"serviceGeneration":params["serviceGeneration"]});
            let bound = if deployment.candidate && params["op"] == "status" {
                &scope
            } else {
                &target
            };
            deployment.permit(
                &self.host, &self.peer, &authority, project, bound, &required,
            )
        };
        let grant = authorize()?;
        if params["op"] == "status" {
            let value = service
                .profile_request(&self.peer, request, &target, || authorize().map(drop))
                .await?;
            authorize()?;
            return Ok(value);
        }
        let command = validate_uuid(&request["commandId"])?;
        let exclusive = profile
            .exclusive
            .clone()
            .try_lock_owned()
            .map_err(|_| fail("CONTROL_BUSY"))?;
        let previous = profile.generation.get();
        ensure!(
            params["profileId"] == profile.id
                && params["expectedProfileGeneration"] == previous
                && previous < 9007199254740991,
            "STALE_GENERATION"
        );
        let intent = json!({"method":request["method"],"params":params,"commandId":command});
        ensure!(
            !deployment.candidate || grant["intent"] == intent,
            "FORBIDDEN"
        );
        let record = self.browser_record(request, project, &target, &Value::Null, digest)?;
        let activity = service.begin_command();
        self.admit_browser(alias, project, &record).await?;
        let host = self.host.clone();
        let principal = self.peer.clone();
        let connection = self.connection.clone();
        let scope = project.to_owned();
        let input = request.clone();
        let identity = target;
        // 准入后由独立任务持锁到原回执落盘，断线不能重放清理或导入。
        let result = tokio::task::spawn_local(async move {
            let _activity = activity;
            let _lock = exclusive;
            let service = host.browsers();
            let key = id(&input["commandId"])?;
            let check = || {
                authority.check(&host, &principal, &identity, &required)?;
                let deployment = service.deployment()?;
                let grant = deployment
                    .permit(&host, &principal, &authority, &scope, &identity, &required)?;
                ensure!(profile.generation.get() == previous, "STALE_GENERATION");
                ensure!(
                    service
                        .client(&connection)
                        .is_some_and(|client| client.methods.contains(&"browser.profile.command"))
                        && (!deployment.candidate || grant["intent"] == intent),
                    "FORBIDDEN"
                );
                Ok(())
            };
            let mut ack = Self::command_ack(key, "unknown");
            if check().is_ok()
                && let Ok(extra) = service
                    .profile_request(&principal, &input, &identity, check)
                    .await
                && check().is_ok()
                && let Some(fields) = extra.as_object()
            {
                let mut value = Self::command_ack(
                    key,
                    if extra.get("error").is_some() {
                        "rejected"
                    } else {
                        "accepted"
                    },
                );
                value.as_object_mut().unwrap().extend(fields.clone());
                let mut outcome = record.clone();
                outcome["browserResult"] = value.clone();
                if record_policy(&outcome, &scope).is_ok() {
                    if value["admissionState"] == "accepted" {
                        profile.generation.set(previous + 1);
                    }
                    ack = value;
                }
            }
            Self::finish_browser(&host, &scope, &record, ack).await
        })
        .await??;
        self.authorize_browser_record(
            alias,
            &self
                .command_record(alias, command)
                .await?
                .context("FORBIDDEN")?,
        )?;
        Ok(result)
    }
    fn browser_record(
        &self,
        request: &Value,
        project: &str,
        target: &Value,
        fence: &Value,
        digest: &str,
    ) -> Result<Value> {
        let method = id(&request["method"])?;
        let params = &request["params"];
        let op = params["op"].as_str().unwrap_or(method);
        let identity = target_identity(
            project,
            target,
            self.host.browsers().deployment()?.generation,
            fence,
            params,
        );
        let mut record = json!({
            "method":method,"operationId":uuid(),"params":{},
            "remote":{
                "hostId":self.host_peer,"devicePeerId":self.peer,"projectId":target["projectId"],
                "commandId":request["commandId"],"method":method,"capability":"submit",
                "admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,
                "target":target,"op":op,"required_permissions":request_permissions(method,params),
                "target_identity":identity
            }
        });
        if let Some(thread) = target.get("threadId") {
            record["threadId"] = thread.clone();
        }
        Ok(record)
    }
    fn browser_access(&self, alias: &str, required: &Permissions) -> Result<()> {
        self.authorize(Some(alias), "observe")?;
        if required.contains(&Permission::InteractiveCapture) {
            ensure!(
                self.host
                    .browsers()
                    .client(&self.connection)
                    .is_some_and(|c| c.interactive)
                    && self.browser_authority().interactive(&self.host, &self.peer),
                "FORBIDDEN"
            );
        }
        if required.contains(&Permission::Submit) {
            self.authorize(Some(alias), "submit")?;
        }
        if required.contains(&Permission::Manage) {
            self.authorize(Some(alias), "manage")?;
        }
        ensure!(
            !required.contains(&Permission::LocalHuman)
                || (self.local && self.browser_device.is_none()),
            "FORBIDDEN"
        );
        Ok(())
    }
    pub(super) fn authorize_browser_record(&self, alias: &str, row: &Value) -> Result<()> {
        let project = self.project_id(alias)?;
        let required = record_policy(row, &project)?;
        self.browser_access(alias, &required)?;
        let remote = &row["remote"];
        ensure!(
            remote["admittedGrantRevision"] == self.grant["revision"]
                && remote["target"]["projectId"] == alias,
            "FORBIDDEN"
        );
        let deployment = self.host.browsers().deployment()?;
        if let Some(identity) = remote.get("target_identity") {
            ensure!(
                identity["providerGeneration"] == deployment.generation.to_string(),
                "FORBIDDEN"
            );
        }
        deployment.receipt_grant(
            &self.host,
            &self.peer,
            &self.browser_authority(),
            &project,
            &remote["target"],
            &required,
        )?;
        Ok(())
    }
}

fn validate_input(event: &Value) -> Result<()> {
    let bounded = |key: &str, min: u64, max: u64| {
        event[key]
            .as_u64()
            .is_some_and(|n| (min..=max).contains(&n))
    };
    let valid = match event["kind"].as_str() {
        Some("mouse" | "wheel") => {
            bounded("x", 0, 1919)
                && bounded("y", 0, 1079)
                && bounded("modifiers", 0, 15)
                && if event["kind"] == "mouse" {
                    bounded("buttons", 0, 7) && bounded("clickCount", 0, 3)
                } else {
                    ["deltaX", "deltaY"]
                        .iter()
                        .all(|k| event[k].as_f64().is_some_and(|v| v.abs() <= 10000.))
                }
        }
        Some("resize") => bounded("width", 1, 1920) && bounded("height", 1, 1080),
        Some("insertText") => event["text"]
            .as_str()
            .is_some_and(|s| (1..=65536).contains(&s.len())),
        Some("key") => {
            bounded("keyCode", 0, 255)
                && bounded("modifiers", 0, 15)
                && ["key", "code"]
                    .iter()
                    .all(|k| event[k].as_str().is_some_and(|s| s.len() <= 64))
        }
        _ => false,
    };
    ensure!(valid, "INVALID_PARAMS");
    Ok(())
}

fn validate(method: &str, params: &Value) -> Result<()> {
    fn parse<T: serde::de::DeserializeOwned>(params: &Value) -> Result<T> {
        serde_json::from_value(params.clone()).map_err(|_| fail("INVALID_PARAMS"))
    }
    match method {
        "browser.session.open" => {
            let p = parse::<protocol::BrowserSessionOpenParams>(params)?;
            ensure!(
                (1..=1920).contains(&p.viewport.width)
                    && (1..=1080).contains(&p.viewport.height)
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
                p.max_fps.is_none_or(
                    |v| (1..=if params["codec"] == "hybrid" { 60 } else { 10 }).contains(&v)
                ),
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
        "browser.page.command" => {
            parse::<protocol::BrowserPageCommandParams>(params)?;
            if params["op"] == "input" {
                validate_input(&params["event"])?;
            }
        }
        "browser.annotation.command" => {
            parse::<protocol::BrowserAnnotationCommandParams>(params)?;
        }
        "browser.annotation.query" => {
            parse::<protocol::BrowserAnnotationQueryParams>(params)?;
        }
        "browser.transfer.command" => {
            parse::<protocol::BrowserTransferCommandParams>(params)?;
            if params["op"] == "registerDocument" {
                ensure!(
                    params["relativePath"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 4096),
                    "INVALID_PARAMS"
                );
            }
        }
        "browser.profile.command" => {
            parse::<protocol::BrowserProfileCommandParams>(params)?;
        }
        "browser.profile.query" => {
            parse::<protocol::BrowserProfileQueryParams>(params)?;
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    ensure!(
        params.get("userIntent").is_none_or(|v| v == true),
        "INVALID_PARAMS"
    );
    if extension(method).is_some() {
        if let Some(fence) = params.get("fence") {
            let page = &fence["page"];
            for key in ["sessionId", "pageId", "providerGeneration"] {
                validate_uuid(&page[key])?;
            }
            for key in ["projectId", "serviceGeneration", "threadId"] {
                id(&page["target"][key])?;
            }
            for key in ["pageGeneration", "documentGeneration", "controlEpoch"] {
                ensure!(
                    fence[key].as_u64().is_some_and(|n| n <= 9007199254740991),
                    "INVALID_PARAMS"
                );
            }
        } else {
            id(&params["projectId"])?;
            id(&params["serviceGeneration"])?;
        }
        for key in ["expectedProfileGeneration", "revision"] {
            if let Some(v) = params.get(key) {
                ensure!(
                    v.as_u64().is_some_and(|n| n <= 9007199254740991),
                    "INVALID_PARAMS"
                );
            }
        }
        if params["op"] == "setViewport" {
            ensure!(
                params["width"].as_u64().is_some_and(|n| n <= 1920)
                    && params["height"].as_u64().is_some_and(|n| n <= 1080),
                "LIMIT_EXCEEDED"
            );
            ensure!(
                ["width", "height"]
                    .iter()
                    .all(|k| params[k].as_u64().is_some_and(|n| (1..=4096).contains(&n)))
                    && params["scale"]
                        .as_f64()
                        .is_some_and(|n| (0.5..=4.).contains(&n)),
                "LIMIT_EXCEEDED"
            );
        }
        if let Some(value) = params.get("value") {
            ensure!(
                value
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && v.len() <= 500),
                "INVALID_PARAMS"
            );
        }
        for (key, max) in [("url", 8192), ("origin", 2048)] {
            if let Some(v) = params.get(key) {
                let raw = v.as_str().context("INVALID_PARAMS")?;
                let url = url::Url::parse(raw).map_err(|_| fail("INVALID_PARAMS"))?;
                ensure!(
                    raw.len() <= max
                        && matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                        && (key != "origin" || url.origin().ascii_serialization() == raw),
                    "INVALID_PARAMS"
                );
            }
        }
    }
    for key in [
        "captureId",
        "selectionId",
        "profileId",
        "trialId",
        "pageId",
        "frameId",
        "downloadId",
        "intentId",
        "documentRef",
    ] {
        if let Some(value) = params.get(key) {
            validate_uuid(value)?;
        }
    }
    Ok(())
}
impl Session {
    pub(super) async fn browser_request(&mut self, method: &str, request: &Value) -> Result<Value> {
        let service = self.host.browsers();
        let client = service.client(&self.connection).context("FORBIDDEN")?;
        let params = &request["params"];
        validate(method, params)?;
        let ctx = &request["context"];
        let _: protocol::BrowserContext =
            serde_json::from_value(ctx.clone()).map_err(|_| fail("INVALID_PARAMS"))?;
        let alias = id(&ctx["projectId"])?;
        let generation = id(&ctx["serviceGeneration"])?;
        id(&ctx["gatewayGeneration"])?;
        let write = !is_read(method);
        let op = params["op"].as_str().unwrap_or(method);
        let input = method == "browser.page.command" && op == "input";
        let hybrid = method == "browser.session.subscribe" && params["codec"] == "hybrid";
        if input || hybrid {
            ensure!(
                client.interactive
                    && client
                        .desktop
                        .as_ref()
                        .is_some_and(|ticket| ticket.bound(&self.host, &self.connection))
                    && self.browser_authority().interactive(&self.host, &self.peer)
                    && (!hybrid || params["frames"] == true),
                "FORBIDDEN"
            );
        }
        let required = request_permissions(method, params);
        ensure!(params["frames"] != true || client.frames, "FORBIDDEN");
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
        let project = self.project_id(alias)?;
        self.browser_access(alias, &required)?;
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
        let replay = async || -> Result<Option<Value>> {
            if write && let Some(record) = self.command_record(alias, command).await? {
                check_digest(&record["remote"], method, &digest)?;
                self.authorize_browser_record(alias, &record)?;
                return Ok(Some(
                    record
                        .get("browserResult")
                        .cloned()
                        .unwrap_or_else(|| Self::command_ack(command, "unknown")),
                ));
            }
            Ok(None)
        };
        if let Some(result) = replay().await? {
            return Ok(result);
        }
        ensure!(client.methods.contains(&method), "CAPABILITY_UNAVAILABLE");
        let extension_handler = extension(method).and_then(feature);
        if let Some(handler) = extension_handler {
            ensure!(handler.enabled, "CAPABILITY_UNAVAILABLE");
            (handler.validate)(params)?;
        }
        if matches!(op, "status" | "clearCache" | "clearAll" | "importChrome") {
            ensure!(
                params["projectId"] == alias && params["serviceGeneration"] == generation,
                "FORBIDDEN"
            );
            return self
                .profile_request(request, &project, required, &digest)
                .await;
        }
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

        let authority = self.browser_authority();
        let authorize = || -> Result<Value> {
            self.host.admission()?;
            self.browser_access(alias, &required)?;
            ensure!(
                self.project(alias)? == (project.clone(), generation.to_string()),
                "STALE_GENERATION"
            );
            service.deployment()?.permit(
                &self.host, &self.peer, &authority, &project, target, &required,
            )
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
        let intent = || -> Result<()> {
            let grant = authorize()?;
            if service.deployment()?.candidate
                && (open || method.ends_with(".command") || params["userIntent"] == true)
            {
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
        let activity = (!is_read(method)).then(|| service.begin_command());
        let mut pending_browser = None;
        let page = if open {
            let connections = &self.host.schedules.connections;
            let lease = connections
                .frontend_browser_lease(
                    &self.host,
                    &crate::server::browser_service::BrowserProvider::HostChromium,
                    &project,
                )
                .await?
                .context("PROVIDER_LOST")?;
            authorize()?;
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
            if let Some(result) = replay().await? {
                return Ok(result);
            }
            intent()?;
            // 后台和 CLI 线程可能没有前台发送记录，显式打开成功才绑定 Chromium。
            if !service.router.disabled() {
                pending_browser = service
                    .router
                    .pending_turn(
                        &project,
                        generation,
                        thread,
                        &crate::server::browser_service::BrowserProvider::HostChromium,
                        &lease,
                    )?
                    .map(|pending| (pending, thread.to_owned()));
            }
            service.reserve(&self.peer, &project, lease, authority.clone(), params)?
        } else {
            let page = service.lookup(page_ref, &self.peer, &project)?;
            page.authorized(&self.host, &required)?;
            if method == "browser.session.subscribe" {
                return client
                    .subscriptions
                    .borrow_mut()
                    .open(page, params, client.frames);
            }
            if !write {
                let fence = &params["fence"];
                page.validate(fence)?;
                ensure!(!page.input_pending.get(), "CONTROL_BUSY");
                if let Some(handler) = extension_handler {
                    let value = page
                        .feature_query(&self.host, handler, method, params, &required)
                        .await?;
                    authorize()?;
                    page.validate(fence)?;
                    if let Some(event) = (handler.event)(&value) {
                        page.emit(event);
                    }
                    return Ok(value);
                }
                if method == "browser.check" {
                    let rect = page.geometry(params)?;
                    if let Some(rect) = rect {
                        let checked = service
                            .deployment()?
                            .request_checked(method, fence, params, || {
                                authorize()?;
                                page.validate(fence)
                            })
                            .await?;
                        authorize()?;
                        page.validate(fence)?;
                        if checked["rect"] == rect {
                            return Ok(json!({"fence":fence,"valid":true,"rect":rect}));
                        }
                        return Ok(json!({"fence":fence,"valid":false,"reason":"changed"}));
                    }
                    return Ok(json!({"fence":fence,"valid":false,"reason":"missing"}));
                }
            }
            page
        };
        let record = service
            .admit_page(
                &page,
                method,
                input,
                || {
                    intent()?;
                    if !open {
                        page.authorized(&self.host, &required)?;
                        if method == "browser.close" {
                            page.validate_close(&params["fence"])?
                        } else {
                            page.validate(&params["fence"])?
                        }
                        ensure!(!page.input_pending.get(), "CONTROL_BUSY");
                        if method == "browser.page.command" {
                            page.validate_tab(params)?;
                        }
                        let state = page.snapshot();
                        let rect = page.geometry(params)?;
                        ensure!(
                            params.get("selectionId").is_none() || rect.is_some(),
                            "CAPTURE_BLOCKED"
                        );
                        match method {
                            "browser.control.take" => {
                                ensure!(state["owner"] == "agent", "CONTROL_BUSY")
                            }
                            "browser.page.command"
                                if input && params["event"]["kind"] == "resize" =>
                            {
                                ensure!(!page.busy(), "CONTROL_BUSY")
                            }
                            "browser.close" => {}
                            _ => ensure!(state["owner"] == "human", "FORBIDDEN"),
                        }
                    }
                    Ok(())
                },
                async {
                    let record = self.browser_record(
                        request,
                        &project,
                        target,
                        &page.snapshot()["fence"],
                        &digest,
                    )?;
                    self.admit_browser(alias, &project, &record).await?;
                    Ok(record)
                },
            )
            .await?;
        let intent = crate::server::browser_service::Intent::mint(
            &page,
            method,
            params,
            command,
            &self.connection,
        );
        let pending = page.busy();
        let host = self.host.clone();
        let operation = method.to_owned();
        let input = params.clone();
        let key = command.to_owned();
        let scope = project.clone();
        // 断开客户端不能取消已经持久准入的操作。未证实的请求不再派发。
        let task = tokio::task::spawn_local(async move {
            let _activity = activity;
            let policy = record_policy(&record, &scope)?;
            let result = page
                .perform(&host, &operation, &input, &key, intent, &policy)
                .await;
            if policy.contains(&Permission::DesktopInput) {
                page.input_pending.set(false);
            }
            let result = page.authorized(&host, &policy).and(result);
            let value = match result {
                Ok(extra) => {
                    if extra.get("error").is_none()
                        && let Some((pending, thread)) = pending_browser
                    {
                        pending.commit(&host.browsers().router, &thread, None);
                    }
                    if operation == "browser.session.open"
                        && extra.get("error").is_some()
                        && page.snapshot()["cleanupConfirmed"] == true
                    {
                        host.browsers().remove(&page);
                    }
                    let mut a = Self::command_ack(
                        &key,
                        if extra.get("error").is_some() {
                            "rejected"
                        } else {
                            "accepted"
                        },
                    );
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
                    // 扩展命令的拒绝回执遵循 BrowserUnconfirmed，附带 state 会使回执校验失败。
                    if extension(&operation).is_none() {
                        a["state"] = page.snapshot();
                    }
                    a
                }
                Err(_) => {
                    if operation == "browser.session.open" {
                        if page.snapshot()["cleanupConfirmed"] != true {
                            // 打开失败但尚未拿到监督端清理确认时，尝试一次有界关闭确认，避免死页永久阻塞重试。
                            let fence = page.snapshot()["fence"].clone();
                            let closed = if let Ok(deployment) = host.browsers().deployment() {
                                tokio::time::timeout(
                                    std::time::Duration::from_secs(2),
                                    deployment.request_checked(
                                        "browser.close",
                                        &fence,
                                        &json!({}),
                                        || {
                                            ensure!(
                                                page.snapshot()["fence"] == fence,
                                                "STALE_GENERATION"
                                            );
                                            Ok(())
                                        },
                                    ),
                                )
                                .await
                                .ok()
                                .and_then(Result::ok)
                            } else {
                                None
                            };
                            if closed.is_some_and(|r| r["cleanupConfirmed"] == true) {
                                page.fail_cleaned();
                            } else {
                                page.fail();
                            }
                        }
                        let snapshot = page.snapshot();
                        if snapshot["cleanupConfirmed"] == true {
                            host.browsers().remove(&page);
                            let mut ack = Self::command_ack(&key, "unknown");
                            if page.authorized(&host, &policy).is_ok() {
                                ack["state"] = snapshot;
                            }
                            ack
                        } else {
                            Self::command_ack(&key, "unknown")
                        }
                    } else {
                        page.fail();
                        Self::command_ack(&key, "unknown")
                    }
                }
            };
            Self::finish_browser(&host, &scope, &record, value).await
        });
        if pending {
            return Ok(Self::command_ack(command, "pending"));
        }
        let result = task.await??;
        authorize()?;
        if let Some(row) = self.command_record(alias, command).await? {
            self.authorize_browser_record(alias, &row)?;
        } else {
            anyhow::bail!("FORBIDDEN");
        }
        if client.interactive
            && (method == "browser.close" || (method == "browser.page.command" && op == "closeTab"))
            && result["admissionState"] == "accepted"
            && result["state"]["cleanupConfirmed"] == true
        {
            self.host
                .prepare_browser_standby(&self.connection, &project, generation);
        }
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
    fn browser_discovery_needs_explicit_human_intent() {
        let fence = json!({"page":{"target":{"projectId":"p","threadId":"t","serviceGeneration":"s"},"pageId":uuid(),"providerGeneration":uuid(),"sessionId":uuid()},"documentGeneration":1,"pageGeneration":1,"controlEpoch":1});
        for mut p in [
            json!({"op":"discoverFrames","fence":fence}),
            json!({"op":"registerDocument","fence":fence,"relativePath":"file.html","scope":"exactHtml"}),
        ] {
            for value in [json!(false), json!("true"), Value::Null] {
                p["userIntent"] = value;
                assert!(validate("browser.transfer.command", &p).is_err());
            }
            p["userIntent"] = json!(true);
            assert!(validate("browser.transfer.command", &p).is_ok());
        }
    }
    #[test]
    fn browser_pick_intent_requires_an_explicit_supported_capture() {
        let page = json!({"target":{"projectId":"p","threadId":"t","serviceGeneration":"s"},"pageId":uuid(),"providerGeneration":uuid(),"sessionId":uuid()});
        let fence = json!({"page":page,"documentGeneration":1,"pageGeneration":1,"controlEpoch":1});
        for (method, mut params, supported) in [
            (
                "browser.capture",
                json!({"mode":"viewport","fence":fence}),
                true,
            ),
            (
                "browser.capture",
                json!({"mode":"element","selectionId":uuid(),"fence":fence}),
                true,
            ),
            (
                "browser.capture",
                json!({"mode":"region","rect":{"x":0,"y":0,"width":50,"height":20},"fence":fence}),
                false,
            ),
            (
                "browser.annotation.command",
                json!({"op":"captureStyleTrialAfter","trialId":uuid(),"revision":1,"fence":fence}),
                true,
            ),
            (
                "browser.annotation.command",
                json!({"op":"undoStyleTrial","trialId":uuid(),"revision":1,"fence":fence}),
                false,
            ),
        ] {
            assert!(validate(method, &params).is_ok());
            params["userIntent"] = json!(false);
            assert!(validate(method, &params).is_err());
            params["userIntent"] = json!(true);
            assert_eq!(validate(method, &params).is_ok(), supported);
            params["interactiveCapture"] = json!(true);
            assert!(validate(method, &params).is_err());
        }
    }
    #[test]
    fn desktop_input_is_closed_and_hybrid_is_opt_in() {
        let page = json!({"target":{"projectId":"p","threadId":"t","serviceGeneration":"s"},"pageId":uuid(),"providerGeneration":uuid(),"sessionId":uuid()});
        let fence = json!({"page":page,"documentGeneration":1,"pageGeneration":1,"controlEpoch":1});
        let mut input =
            json!({"op":"input","fence":fence,"event":{"kind":"insertText","text":"中文"}});
        assert!(validate("browser.page.command", &input).is_ok());
        input["event"]["expression"] = json!("invalid");
        assert!(validate("browser.page.command", &input).is_err());
        input["event"] = json!({"kind":"Runtime.evaluate","text":"invalid"});
        assert!(validate("browser.page.command", &input).is_err());
        input["event"] = json!({"kind":"resize","width":1921,"height":700});
        assert!(validate("browser.page.command", &input).is_err());
        let mut stream = json!({"page":page,"frames":true,"maxFps":60,"codec":"hybrid"});
        assert!(validate("browser.session.subscribe", &stream).is_ok());
        stream["codec"] = json!("jpeg");
        assert!(validate("browser.session.subscribe", &stream).is_err());
    }
    #[tokio::test]
    async fn remote_cannot_negotiate_or_use_desktop_input_and_frames() {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(crate::server::schedules::tests::fixture(root.path()));
        let page = json!({"target":{"projectId":"p","threadId":"t","serviceGeneration":"s"},"pageId":uuid(),"providerGeneration":uuid(),"sessionId":uuid()});
        let fence = json!({"page":page,"documentGeneration":1,"pageGeneration":1,"controlEpoch":1});
        let context = json!({"projectId":"p","serviceGeneration":"s","gatewayGeneration":host.identity.generation,"grantRevision":0});
        for kind in [
            gateway_owner::TransportKind::Direct,
            gateway_owner::TransportKind::Relay,
        ] {
            let mut session = Session::local(host.clone(), uuid()).unwrap();
            session.local = false;
            session.kind = kind;
            let _client = host.browsers().connect(
                &session.connection,
                false,
                gateway_owner::LocalSession::browser_methods(|_| true, true, true),
            );
            let hello = session.describe(true);
            let caps = hello["negotiatedCapabilities"].as_array().unwrap();
            assert!(caps.contains(&json!("browserPageV1")));
            assert!(!caps.contains(&json!("browserInteractiveV1")));
            for (method, params) in [
                (
                    "browser.page.command",
                    json!({"op":"input","fence":fence,"event":{"kind":"insertText","text":"test"}}),
                ),
                (
                    "browser.session.subscribe",
                    json!({"page":page,"frames":true,"maxFps":60,"codec":"hybrid"}),
                ),
            ] {
                let error = session
                    .browser_request(method, &json!({"context":context,"params":params}))
                    .await
                    .unwrap_err();
                assert_eq!(error.to_string(), "FORBIDDEN");
            }
        }
    }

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
    #[test]
    fn browser_only_advertises_enabled_groups_and_read_only_clients_do_not_gain_writes() {
        assert_eq!(BROWSER_METHODS.len(), 14);
        assert_eq!(
            gateway_owner::LocalSession::browser_methods(|_| true, true, true).len(),
            BROWSER_METHODS
                .iter()
                .filter(|m| extension(m).is_none_or(enabled))
                .count()
        );
        assert_eq!(
            gateway_owner::LocalSession::browser_methods(|s| s == "browserServiceV1", true, false),
            ["browser.session.subscribe", "browser.check"]
        );
        assert!(gateway_owner::LocalSession::browser_methods(|_| false, true, true).is_empty());
        assert!(gateway_owner::LocalSession::browser_methods(|_| true, false, true).is_empty());
        assert!(
            permissions("browser.profile.command", "devtools", false).is_superset(
                &Permissions::from([Permission::LocalHuman, Permission::Manage])
            )
        );
        for op in [
            "allowNextDownload",
            "fileHandoff",
            "discoverFrames",
            "registerDocument",
        ] {
            assert!(
                permissions("browser.transfer.command", op, false)
                    .contains(&Permission::LocalHuman)
            );
        }
        assert!(
            !permissions("browser.profile.query", "status", false).contains(&Permission::Submit)
        );
    }

    #[tokio::test]
    async fn browser_journal_rechecks_original_operation_after_restart() {
        tokio::task::LocalSet::new()
            .run_until(journal_restart())
            .await;
    }
    async fn journal_restart() {
        use areal_local_service::storage;
        let root = tempfile::tempdir().unwrap();
        let provider = uuid();
        let host_id = uuid();
        let generation = uuid();
        let fixture = || {
            let mut host = crate::server::schedules::tests::fixture(root.path());
            host.identity.host_id = host_id.clone();
            host.identity.generation = generation.clone();
            Rc::new(host)
        };
        let host = fixture();
        let dir = host.home.join("host");
        let _listener =
            std::os::unix::net::UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
        storage::write(
            &dir.join("browser-candidate.json"),
            &json!({"projectId":"project","generation":provider,"principal":LOCAL_PEER}),
        )
        .unwrap();
        host.browsers().init(&host);
        let mut session = Session::local(host.clone(), uuid()).unwrap();
        let profile = host.browsers().profile("project");
        let target = json!({"projectId":"project","serviceGeneration":"service","workspaceId":"project","providerGeneration":provider,"profileId":profile.id});
        let context = json!({"projectId":"project","serviceGeneration":"service","gatewayGeneration":generation,"grantRevision":0});
        let grant = |target: &Value, manage: bool, capture: bool| {
            storage::write(&dir.join("browser-grant.json"),&json!({"principal":LOCAL_PEER,"hostGeneration":generation,"providerGeneration":provider,"target":target,"view":true,"browse":true,"manage":manage,"capture":capture})).unwrap();
        };
        let save = async |request: &Value, target: &Value, result: Value| {
            let method = request["method"].as_str().unwrap();
            validate(method, &request["params"]).unwrap();
            let digest = storage::digest(
                json!([
                    method,
                    request["params"],
                    context,
                    generation,
                    "project",
                    provider
                ])
                .to_string()
                .as_bytes(),
            );
            let record = session
                .browser_record(
                    request,
                    "project",
                    target,
                    &request["params"]["fence"],
                    &digest,
                )
                .unwrap();
            host.journal
                .native_admit("project", record.clone(), false)
                .await
                .unwrap();
            let pending = session
                .command_record("project", request["commandId"].as_str().unwrap())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(pending["remote"], record["remote"]);
            let mut outcome = record.clone();
            outcome["browserResult"] = result;
            outcome["admissionState"] = json!("accepted");
            host.journal
                .native_finish("project", &record, Some(outcome))
                .await
                .unwrap();
        };
        let command = uuid();
        let method = "browser.profile.command";
        let request = json!({"id":"1","commandId":command,"context":context,"method":method,"params":{"op":"clearCache","projectId":"project","serviceGeneration":"service","profileId":profile.id,"expectedProfileGeneration":1}});
        // 缺 manage 时没有日志。模拟准入后原连接不再具备该方法，禁止派发并保留 UNKNOWN。
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            let registration = &slot.registration;
            slot.state = "ready".into();
            slot.service = Some(serde_json::from_value(json!({
                "protocolVersion":1,"serviceId":"fixture","generation":"service",
                "workspace":registration.workspace,"dataDir":registration.data_dir,
                "configFingerprint":"fixture","owner":host.owner(),"endpoint":"ws://127.0.0.1:1/",
                "webUrl":"","authFile":"/tmp/auth","logFile":"/tmp/log","hostPid":1,"corePid":2,"state":"ready"
            })).unwrap());
        }
        let mut pending = request.clone();
        let key = uuid();
        pending["commandId"] = json!(key);
        let manage = permissions(method, "clearCache", false);
        grant(&target, false, false);
        assert!(
            session
                .profile_request(&pending, "project", manage.clone(), "digest")
                .await
                .is_err()
        );
        assert!(
            session
                .command_record("project", &key)
                .await
                .unwrap()
                .is_none()
        );
        storage::write(
            &dir.join("browser-grant.json"),
            &json!({
                "principal":LOCAL_PEER,"hostGeneration":generation,"providerGeneration":provider,
                "target":target,"view":true,"browse":true,"manage":true,
                "intent":{"commandId":key,"method":method,"params":pending["params"]}
            }),
        )
        .unwrap();
        let client = host.browsers().connect(&session.connection, false, vec![]);
        let unresolved = session
            .profile_request(&pending, "project", manage, "digest")
            .await
            .unwrap();
        assert_eq!(unresolved["admissionState"], "unknown");
        assert_eq!(profile.generation.get(), 1);
        assert_eq!(
            session
                .command_read("project", &json!({"commandId":key}))
                .await
                .unwrap()["browserResult"],
            unresolved
        );
        drop(client);
        let accepted = |command: &str, fields: Value| {
            let mut result = Session::command_ack(command, "accepted");
            result
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            result
        };
        let result = accepted(
            &command,
            json!({"method":method,"op":"clearCache","target":target,"previousProfileGeneration":1,"profileGeneration":2,"completed":true}),
        );
        save(&request, &target, result.clone()).await;
        {
            let _guard = profile.exclusive.try_lock().unwrap();
            assert!(
                host.browsers()
                    .profile("project")
                    .exclusive
                    .try_lock()
                    .is_err()
            );
            profile.generation.set(2);
        }
        let capture = uuid();
        let page_target =
            json!({"projectId":"project","serviceGeneration":"service","threadId":"thread"});
        let fence = json!({"page":{"target":page_target,"sessionId":uuid(),"pageId":uuid(),"providerGeneration":provider},"pageGeneration":1,"documentGeneration":1,"controlEpoch":1});
        let annotation = json!({"id":"2","context":context,"method":"browser.annotation.command","commandId":capture,"params":{"op":"captureStyleTrialAfter","trialId":uuid(),"revision":1,"fence":fence}});
        let media = format!("areal://blob/{}", "a".repeat(64));
        save(
            &annotation,
            &page_target,
            accepted(
                &capture,
                json!({"method":"browser.annotation.command","op":"captureStyleTrialAfter","mediaRef":media,"captureId":uuid(),"width":1,"height":1,"mime":"image/png","state":{"fence":fence,"revision":1,"phase":"ready","owner":"human","cleanupConfirmed":false}}),
            ),
        ).await;
        // 用真实 Unix 收发与同一份准入记录注入撤权。未启用的操作仅由测试端返回受限结果。
        _listener.set_nonblocking(true).unwrap();
        let listener = tokio::net::UnixListener::from_std(_listener).unwrap();
        let mut reader = Session::local(host.clone(), uuid()).unwrap();
        let _reader = host.browsers().connect(&reader.connection, false, vec![]);
        for permission in ["browse", "capture", "manage"] {
            for stage in ["before", "await", "dropped"] {
                let (mut input, bound) = if permission == "manage" {
                    (request.clone(), &target)
                } else {
                    (annotation.clone(), &page_target)
                };
                let key = uuid();
                input["commandId"] = json!(key);
                let mut restricted = if permission == "manage" {
                    result.clone()
                } else {
                    session
                        .command_record("project", &capture)
                        .await
                        .unwrap()
                        .unwrap()["browserResult"]
                        .clone()
                };
                restricted["commandId"] = json!(key);
                let set = |revoked: bool| {
                    let mut grants = json!({"principal":LOCAL_PEER,"hostGeneration":generation,"providerGeneration":provider,"target":bound,"view":true,"browse":true,"manage":true,"capture":true});
                    grants[permission] = json!(!revoked);
                    storage::write(&dir.join("browser-grant.json"), &grants).unwrap();
                };
                set(false);
                let method = id(&input["method"]).unwrap();
                let required = permissions(method, id(&input["params"]["op"]).unwrap(), false);
                let deployment = host.browsers().deployment().unwrap();
                let authorize = || {
                    deployment
                        .receipt_grant(
                            &host,
                            LOCAL_PEER,
                            &Default::default(),
                            "project",
                            bound,
                            &required,
                        )
                        .map(|_| ())
                };
                authorize().unwrap();
                let effects = std::cell::Cell::new(0);
                if stage == "before" {
                    set(true);
                }
                let provider_call = deployment.request_checked(
                    method,
                    &input["params"]["fence"],
                    &input["params"],
                    authorize,
                );
                let peer = async {
                    loop {
                        let (mut socket, _) = listener.accept().await.unwrap();
                        let Some(mut message) =
                            crate::wire::read(&mut tokio::io::BufReader::new(&mut socket))
                                .await
                                .unwrap()
                        else {
                            if stage == "before" {
                                return;
                            }
                            continue;
                        };
                        assert_eq!(message["params"], input["params"]);
                        effects.set(effects.get() + 1);
                        if stage == "await" {
                            set(true);
                        }
                        message["result"] = restricted.clone();
                        crate::wire::write(&mut socket, &message).await.unwrap();
                        return;
                    }
                };
                let (reply, ()) = tokio::join!(provider_call, peer);
                assert_eq!(reply.is_ok(), stage == "dropped");
                if stage == "dropped" {
                    assert_eq!(reply.unwrap(), restricted);
                    set(true);
                }
                save(
                    &input,
                    bound,
                    if stage == "dropped" {
                        restricted
                    } else {
                        Session::command_ack(&key, "unknown")
                    },
                )
                .await;
                assert!(
                    reader.request(&input).await.is_err(),
                    "{permission} {stage}"
                );
                assert!(
                    reader
                        .command_read("project", &json!({"commandId":key}))
                        .await
                        .is_err(),
                    "{permission} {stage}"
                );
                assert_eq!(effects.get(), usize::from(stage != "before"));
            }
        }
        drop(_reader);
        drop(reader);
        grant(&target, true, false);
        let _client =
            host.browsers()
                .connect(&session.connection, false, vec!["browser.profile.command"]);
        assert_eq!(session.request(&request).await.unwrap(), result);
        drop(_client);
        drop(session);
        drop(host);
        let host = fixture();
        host.browsers().init(&host);
        let mut session = Session::local(host.clone(), uuid()).unwrap();
        let _client = host.browsers().connect(&session.connection, false, vec![]);
        let read = |key: &str| json!({"commandId":key});
        grant(&target, true, false);
        let view = session
            .command_read("project", &read(&command))
            .await
            .unwrap();
        assert_eq!(view["browserResult"], result);
        assert!(view.get("threadId").is_none());
        assert_eq!(session.request(&request).await.unwrap(), result);
        for (key, value) in [
            ("op", json!("clearAll")),
            ("expectedProfileGeneration", json!(2)),
            ("profileId", json!(uuid())),
        ] {
            let mut bad = request.clone();
            bad["params"][key] = value;
            assert_eq!(
                session.request(&bad).await.unwrap_err().to_string(),
                "ID_CONFLICT"
            );
        }
        grant(&target, false, true);
        assert!(
            session
                .command_read("project", &read(&command))
                .await
                .is_err()
        );
        assert!(session.request(&request).await.is_err());
        grant(&page_target, false, true);
        assert_eq!(
            session
                .command_read("project", &read(&capture))
                .await
                .unwrap()["browserResult"]["mediaRef"],
            media
        );
        grant(&page_target, true, false);
        assert!(
            session
                .command_read("project", &read(&capture))
                .await
                .is_err()
        );
        assert!(session.request(&annotation).await.is_err());
        let mut row = session
            .command_record("project", &command)
            .await
            .unwrap()
            .unwrap();
        row["browserResult"]["profileGeneration"] = json!(3);
        assert!(record_policy(&row, "project").is_err());
        row["remote"].as_object_mut().unwrap().remove("op");
        assert!(record_policy(&row, "project").is_err());
    }
}
