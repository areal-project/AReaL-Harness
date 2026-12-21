use super::*;

type RuntimeCaller<'a> = (
    Option<&'a str>,
    bool,
    Option<&'a crate::server::loopback::DesktopTicket>,
);

fn matching_source(snapshot: Value, source_id: &str) -> Result<Value> {
    ensure!(
        snapshot["sourceId"] == source_id,
        error("sourceNotFound", "Remote source does not match")
    );
    Ok(snapshot)
}
async fn source_async(host: &Host, source_id: &str) -> Result<Value> {
    matching_source(
        host.remote.snapshot_async(&host.migration).await?,
        source_id,
    )
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn grant_projects(request: &Value) -> Result<Vec<String>> {
    let values = request["projects"]
        .as_array()
        .filter(|projects| !projects.is_empty())
        .context("Remote projects are missing")?;
    let mut projects = Vec::new();
    for value in values {
        let project = value.as_str().context("invalid Remote project")?.to_owned();
        if project == "*" {
            return Ok(vec!["*".to_owned()]);
        }
        if !projects.contains(&project) {
            projects.push(project);
        }
    }
    Ok(projects)
}
fn pair_link_parts(
    config: &Value,
    host_peer: &str,
    invite_secret: &str,
    transport: &str,
    direct_origin: Option<&str>,
    fingerprint: Option<&str>,
) -> Result<(String, String)> {
    let mut fragment = url::form_urlencoded::Serializer::new(String::new());
    fragment
        .append_pair("host", host_peer)
        .append_pair("invite", invite_secret);
    let origin = if transport == "relay" {
        fragment.append_pair(
            "room",
            config["room"].as_str().context("Relay room is missing")?,
        );
        let origin = config["relay"]
            .as_str()
            .context("Relay origin is missing")?
            .to_owned();
        append_local_transport(config, &origin, fingerprint, &mut fragment)?;
        origin
    } else {
        direct_origin.context("Direct is unavailable")?.to_owned()
    };
    Ok((origin, fragment.finish()))
}
fn append_local_transport(
    config: &Value,
    origin: &str,
    fingerprint: Option<&str>,
    fragment: &mut url::form_urlencoded::Serializer<'_, String>,
) -> Result<()> {
    if config["relayLocal"]["enabled"] == true && config["relayLocal"]["origin"] == origin {
        fragment.append_pair("local", "1");
        if origin.starts_with("https://") {
            fragment.append_pair(
                "cert",
                fingerprint.context("local Relay TLS identity missing")?,
            );
        }
    }
    Ok(())
}
fn pair_payload(host: &Host, config: &Value, invite: &Invite) -> Result<Value> {
    let identity = wire::Identity::from_base64(
        config["identity"]
            .as_str()
            .context("Remote identity is missing")?,
    )?;
    let direct = host
        .gateway
        .direct
        .borrow()
        .as_ref()
        .map(|handle| handle.origin().to_owned());
    let (origin, fragment) = pair_link_parts(
        config,
        &identity.peer().to_string(),
        &invite.secret,
        &invite.transport,
        direct.as_deref(),
        host.gateway.local_relay.fingerprint().as_deref(),
    )?;
    Ok(json!({"payload":format!("{origin}/#{fragment}"),"expiresAt":invite.expires_at}))
}
impl Host {
    pub(in crate::server) async fn gateway_state_async(&self, source_id: &str) -> Result<Value> {
        let snapshot = source_async(self, source_id).await?;
        self.gateway_state_snapshot(source_id, snapshot)
    }
    pub(in crate::server) fn gateway_state(&self, source_id: &str) -> Result<Value> {
        let snapshot = self.remote.snapshot(&self.migration)?;
        self.gateway_state_snapshot(source_id, snapshot)
    }
    pub(in crate::server) fn gateway_state_snapshot(
        &self,
        source_id: &str,
        snapshot: Value,
    ) -> Result<Value> {
        if snapshot["sourceId"].is_null() {
            self.migration.source_profile(source_id)?;
        } else {
            ensure!(snapshot["sourceId"] == source_id, "sourceNotFound");
        }
        let config = &snapshot["config"];
        let identity = config["identity"]
            .as_str()
            .map(wire::Identity::from_base64)
            .transpose()?;
        let host_peer = identity
            .as_ref()
            .map(|identity| identity.peer().to_string())
            .unwrap_or_default();
        let status = self.gateway.status();
        let grants = config["deviceGrants"]
            .as_array()
            .map(|grants| {
                grants
                    .iter()
                    .map(|grant| {
                        let mut grant = grant.clone();
                        let push = grant.as_object_mut().unwrap().remove("push");
                        grant["pushRegistered"] = json!(push.is_some());
                        grant["online"] =
                            json!(
                                grant["status"] == "active"
                                    && self.gateway.active.borrow().values().any(|active| active
                                        .peer
                                        == grant["devicePeerId"]
                                        && active.revision == grant["revision"]
                                        && active.transport == transport_key(config, active.kind))
                            );
                        grant["lastSeenAt"] = self
                            .gateway
                            .last_seen
                            .borrow()
                            .get(grant["devicePeerId"].as_str().unwrap_or_default())
                            .map_or(Value::Null, |seen| json!(seen));
                        grant
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let relay = config["relay"].as_str().unwrap_or_default();
        let relay_url =
            if config["enabled"] == true && !host_peer.is_empty() && config["room"].is_string() {
                let mut fragment = url::form_urlencoded::Serializer::new(String::new());
                fragment
                    .append_pair("host", &host_peer)
                    .append_pair("room", config["room"].as_str().unwrap());
                let fingerprint = self.gateway.local_relay.fingerprint();
                if append_local_transport(config, relay, fingerprint.as_deref(), &mut fragment)
                    .is_ok()
                {
                    format!("{relay}/#{}", fragment.finish())
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
        let migrated_from_local = config["relayLocal"]["migratedToHosted"] == true;
        let bot_relay = match self.bots.relay_gateway_info() {
            Ok((Some(gw_url), source, signed_in)) => {
                match enrollment::bot_relay_base(&gw_url, None) {
                    Ok(base) => json!({
                        "available": signed_in,
                        "relayBase": base,
                        "configured": true,
                        "signedIn": signed_in,
                        "source": source,
                        "migratedFromLocal": migrated_from_local,
                    }),
                    Err(_) => json!({
                        "available": false,
                        "relayBase": "",
                        "configured": false,
                        "signedIn": signed_in,
                        "source": source,
                        "migratedFromLocal": migrated_from_local,
                    }),
                }
            }
            Ok((None, source, signed_in)) => json!({
                "available": false,
                "relayBase": "",
                "configured": false,
                "signedIn": signed_in,
                "source": source,
                "migratedFromLocal": migrated_from_local,
            }),
            Err(_) => json!({
                "available": false,
                "relayBase": "",
                "configured": false,
                "signedIn": false,
                "source": "unconfigured",
                "migratedFromLocal": migrated_from_local,
            }),
        };
        let is_hosted_bot_relay = !relay.is_empty()
            && (bot_relay["relayBase"].as_str() == Some(relay)
                || config["relayProfiles"].as_array().is_some_and(|profiles| {
                    profiles
                        .iter()
                        .any(|profile| profile["kind"] == "bot" && profile["origin"] == relay)
                }));
        let relay_error = if config["enabled"] != true {
            ""
        } else if status["state"] == "unavailable" {
            match status["relayDiagnostic"].as_str() {
                Some("replaced") => "Relay Host 已被替换；请确认后重新启用",
                Some("unsupported") => "Relay 协议或传输限额不可用，请升级服务或调整配置后重新启用",
                _ if is_hosted_bot_relay => {
                    "无法连接默认托管中继，请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继"
                }
                _ => "远程入口暂不可用",
            }
        } else if is_hosted_bot_relay && status["state"] == "reconnecting" {
            "无法连接默认托管中继，请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继"
        } else {
            ""
        };
        let mut state = json!({"enabled":config["enabled"]==true,"connected":config["enabled"]==true && status["connected"]==true,"relay":relay,"relayError":relay_error,"relayUrl":relay_url,"directEnabled":config["directEnabled"]==true,"directUrl":self.gateway.direct.borrow().as_ref().map(|handle|handle.origin().to_owned()).unwrap_or_default(),"directHostId":if config["directEnabled"]==true{host_peer.as_str()}else{""},"directError":self.gateway.direct_error.borrow().as_str(),"migrationError":"","pushSupported":status["pushSupported"]==true,"deviceGrants":grants,"devices":[],"pending":self.gateway.pairs.borrow().iter().filter(|(_,pair)|pair.expires_at>now() && pair.rejected.get().is_none()).map(|(peer,pair)|{let mut value=json!({"id":peer,"name":pair.name,"fingerprint":peer,"expiresAt":pair.expires_at});if let Some(kind)=&pair.client_kind{value["clientKind"]=json!(kind);}value}).collect::<Vec<_>>(),"network":{"kind":config["network"].get("kind").cloned().unwrap_or(Value::Null),"scope":config["network"].get("visibility").cloned().unwrap_or(Value::Null),"reconciliation":null,"publicOrigin":"","diagnostic":"","policy":"unknown","phoneAccess":"unknown","inspection":null}});
        let mut local_state = self.gateway.local_relay.state();
        if let Some(suggested) = crate::local_relay::suggested_origin(config) {
            local_state["suggestedOrigin"] = json!(suggested);
        }
        state["relayService"] = json!({"local":local_state,"deployment":null,"job":null,"botGateway":bot_relay,"profiles":config["relayProfiles"].as_array().into_iter().flatten().map(|profile|json!({"origin":profile["origin"],"kind":profile["kind"],"active":config["enabled"]==true && config["relay"]==profile["origin"]})).collect::<Vec<_>>()});
        Ok(state)
    }
    pub(in crate::server) async fn list_bot_relay_rooms(&self) -> Result<Value> {
        let (gw_url, token) = self
            .bots
            .active_session()?
            .ok_or_else(|| error("not-logged-in", "请先登录 Bot 账号"))?;
        let relay_base = enrollment::bot_relay_base(&gw_url, None)?;
        enrollment::list_bot_rooms(&relay_base, &token).await
    }
    pub(in crate::server) async fn gateway_control(
        self: &Rc<Self>,
        params: Value,
    ) -> Result<Value> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Control {
            request_id: String,
            expected_generation: String,
            source_id: String,
            request: Value,
            #[serde(default)]
            asset_root: Option<PathBuf>,
        }
        let input: Control = serde_json::from_value(params)?;
        self.admission()?;
        crate::wire::request_id(&input.request_id)?;
        ensure!(
            input.expected_generation == self.identity.generation,
            error("generationMismatch", "Host generation changed")
        );
        ensure!(
            self.remote.native_owner()?.is_some(),
            error("nativeGatewayRequired", "Gateway handoff is required")
        );
        ensure!(
            self.receipt(&input.request_id)?.is_none(),
            error(
                "requestConflict",
                "requestId belongs to a Host lifecycle operation"
            )
        );
        if self.client_operation(&input.request_id)?.is_some()
            && self
                .remote
                .operation(&input.request_id, &self.migration)?
                .is_none()
        {
            return Err(error(
                "requestConflict",
                "requestId belongs to another domain operation",
            ));
        }
        let snapshot = source_async(self, &input.source_id).await?;
        let digest = self.intent_digest(
            "remote.gateway.control",
            &input.source_id,
            &input.request_id,
            &input.request,
        )?;
        if let Some(receipt) = self.remote.operation(&input.request_id, &self.migration)? {
            ensure!(
                (receipt["method"] == "remote.replace"
                    || (receipt["method"] == "remote.gateway.control"
                        && receipt["ephemeral"] == true))
                    && receipt["sourceId"] == input.source_id
                    && receipt["controlDigest"] == digest,
                error("requestConflict", "Remote control parameters differ")
            );
            ensure!(
                receipt["state"] == "completed",
                error("operationPending", "Remote control is unresolved")
            );
            if input.request["operation"] == "pair" {
                let invite = self.gateway.invite.borrow();
                let invite = invite
                    .as_ref()
                    .filter(|invite| {
                        invite.request_id == input.request_id
                            && invite.digest == digest
                            && invite.expires_at > now()
                    })
                    .ok_or_else(|| {
                        error(
                            "operationExpired",
                            "Original pairing invitation is no longer available",
                        )
                    })?;
                return pair_payload(self, &snapshot["config"], invite);
            }
            return self.gateway_state(&input.source_id);
        }
        let mut prepared = None;
        let mut enrolled = false;
        let mut config = snapshot["config"].clone();
        let operation = input.request["operation"]
            .as_str()
            .context("invalid Remote operation")?;
        let fields: &[&str] = match operation {
            "status"
            | "disable"
            | "enableDirect"
            | "disableDirect"
            | "forgetRevoked"
            | "cancelPair"
            | "relayServiceStartLocal"
            | "relayServiceStopLocal"
            | "relayRoomsList" => &["operation"],
            "relayRoomRevoke" => &["operation", "room"],
            "pair" => &["operation", "transport"],
            "enable" => &[
                "operation",
                "relay",
                "code",
                "authMode",
                "label",
                "confirmed",
            ],
            "relayUse" => &["operation", "origin"],
            "revoke" | "reject" => &["operation", "id"],
            "renameDevice" => &["operation", "id", "name"],
            "updateGrant" | "approve" => &["operation", "id", "projects", "preset", "manage"],
            _ => {
                return Err(error(
                    "unsupportedCapability",
                    "Remote operation is unavailable",
                ));
            }
        };
        ensure!(
            input
                .request
                .as_object()
                .is_some_and(|request| request.keys().all(|key| fields.contains(&key.as_str()))),
            error("invalidRequest", "Remote operation fields are invalid")
        );
        match operation {
            "relayServiceStartLocal" => {
                self.local_relay_source(&input.source_id)?;
                crate::local_relay::configure(&mut config)?;
                // 用户显式启用本机 Relay 后，不再由升级收口任务自动切回托管中继。
                config["relayLocal"]["migrationHandled"] = json!(true);
                // 写入凭据与配置前先校验本机 Relay 组件完整性和签名，避免失败后留下 enabled: true 半状态。
                self.gateway.local_relay.ensure_bundle(&self.bin).await?;
                // 目标配置未变化且本机 Relay 已在同地址运行：幂等直接返回，避免重复触发 credential-io 与写密文文件。
                if config == snapshot["config"]
                    && let Some(origin) = config["relayLocal"]["origin"].as_str()
                    && self.gateway.local_relay.is_running_at(origin)
                {
                    self.gateway.relay_reconnect.set(true);
                    self.gateway.refresh_config(&config);
                    return self.gateway_state(&input.source_id);
                }
            }
            "relayServiceStopLocal" => {
                config["relayLocal"]["enabled"] = json!(false);
                if config["relay"] == config["relayLocal"]["origin"] {
                    config["enabled"] = json!(false);
                }
            }
            "relayUse" => {
                let profile = config["relayProfiles"]
                    .as_array()
                    .and_then(|profiles| {
                        profiles
                            .iter()
                            .find(|profile| profile["origin"] == input.request["origin"])
                    })
                    .cloned()
                    .context("Relay profile is not registered")?;
                if profile["kind"] == "local" {
                    let local = self.gateway.local_relay.state();
                    ensure!(
                        local["phase"] == "running" && local["address"] == profile["origin"],
                        "start the local Relay before selecting it"
                    );
                } else if profile["kind"] == "bot" {
                    let origin = enrollment::https_base_url(&profile["origin"])
                        .map_err(|_| anyhow::anyhow!("invalid bot Relay profile"))?;
                    let (gw_url, token, current_uid, start_epoch) =
                        self.bots.active_session_with_owner()?.ok_or_else(|| {
                            error("not-logged-in", "请先登录 Bot 账号后再切换托管中继")
                        })?;
                    let expected_base =
                        enrollment::bot_relay_base(&gw_url, Some(&profile["origin"]))?;
                    ensure!(
                        origin == expected_base,
                        error(
                            "invalid-origin",
                            "托管中继地址必须与当前已登录的 Bot 网关一致"
                        )
                    );
                    if let Some(owner_id) =
                        profile["ownerUserId"].as_str().filter(|s| !s.is_empty())
                        && !current_uid.is_empty()
                        && owner_id != current_uid
                    {
                        return Err(error(
                            "invalidRequest",
                            "该中继房间归属其他 Bot 账号，请重新开启托管中继",
                        ));
                    }
                    let room_id = profile["room"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .context("Relay profile room missing")?;
                    let list = enrollment::list_bot_rooms(&expected_base, &token)
                        .await
                        .map_err(|_| {
                            error(
                                "relay-rooms-failed",
                                "无法核实托管房间状态，请检查网络或 VPN 后重试",
                            )
                        })?;
                    ensure!(
                        enrollment::has_active_room(&list, room_id),
                        error(
                            "invalidRequest",
                            "该托管房间已撤销或不属于当前 Bot 账号，请重新开启托管中继"
                        )
                    );
                    ensure!(
                        self.bots.current_auth_epoch() == start_epoch,
                        error("stale-auth", "Bot 登录状态已变化，请重试")
                    );
                    if !current_uid.is_empty()
                        && profile
                            .get("ownerUserId")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty())
                    {
                        upsert_bot_profile(
                            &mut config,
                            &expected_base,
                            &current_uid,
                            room_id,
                            profile["capability"].as_str().unwrap_or_default(),
                        );
                    }
                } else {
                    let origin = url::Url::parse(
                        profile["origin"]
                            .as_str()
                            .context("Relay profile origin missing")?,
                    )?;
                    ensure!(
                        origin.scheme() == "https"
                            && origin.username().is_empty()
                            && origin.password().is_none()
                            && origin.path() == "/"
                            && origin.query().is_none()
                            && origin.fragment().is_none(),
                        "invalid external Relay profile"
                    );
                }
                config["relay"] = profile["origin"].clone();
                config["room"] = profile["room"].clone();
                config["capability"] = profile["capability"].clone();
                config["relayProtocol"] = json!("areal.remote.v2");
                config["enabled"] = json!(true);
            }
            "pair" => {
                let transport = input
                    .request
                    .get("transport")
                    .map(|transport| transport.as_str().context("invalid pairing transport"))
                    .transpose()?
                    .unwrap_or("direct");
                ensure!(
                    matches!(transport, "relay" | "direct"),
                    error("invalidRequest", "invalid pairing transport")
                );
                if transport == "relay"
                    && config["relayLocal"]["enabled"] == true
                    && config["relay"] == config["relayLocal"]["origin"]
                {
                    crate::local_relay::ensure_local_address(&crate::local_relay::local_origin(
                        &config,
                    )?)?;
                }
                ensure!(
                    if transport == "relay" {
                        config["enabled"] == true && self.gateway.status()["connected"] == true
                    } else {
                        config["directEnabled"] == true && self.gateway.direct.borrow().is_some()
                    },
                    error("invalidRequest", "Connect transport before pairing")
                );
                self.gateway.cancel_pair();
                let mut random = [0; 32];
                std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut random)?;
                let invite = Invite {
                    request_id: input.request_id.clone(),
                    digest: digest.clone(),
                    secret: storage::digest(&random),
                    expires_at: now() + 120_000,
                    transport: transport.into(),
                };
                let result = pair_payload(self, &config, &invite)?;
                self.remote.save_control_receipt(
                    &input.request_id,
                    &input.source_id,
                    &self.identity,
                    &digest,
                )?;
                *self.gateway.invite.borrow_mut() = Some(invite);
                self.changed();
                return Ok(result);
            }
            "cancelPair" | "reject" => {
                if operation == "cancelPair" {
                    self.gateway.cancel_pair();
                } else if let Some(pair) = input.request["id"]
                    .as_str()
                    .and_then(|id| self.gateway.pairs.borrow().get(id).cloned())
                {
                    pair.rejected.set(Some("PAIRING_CANCELLED"));
                    pair.signal.notify_one();
                }
                self.remote.save_control_receipt(
                    &input.request_id,
                    &input.source_id,
                    &self.identity,
                    &digest,
                )?;
                self.changed();
                return self.gateway_state(&input.source_id);
            }
            "approve" => {
                let id = input.request["id"]
                    .as_str()
                    .context("Remote device is missing")?;
                let pair = self
                    .gateway
                    .pairs
                    .borrow()
                    .get(id)
                    .filter(|pair| pair.expires_at > now() && pair.rejected.get().is_none())
                    .cloned()
                    .ok_or_else(|| error("invalidRequest", "Pairing request has expired"))?;
                let projects = grant_projects(&input.request)?;
                let mut capabilities = match input.request["preset"].as_str() {
                    Some("Observer") => json!(["observe", "review"]),
                    Some("Operator") => json!([
                        "observe",
                        "review",
                        "submit",
                        "interrupt",
                        "answer",
                        "pauseTask"
                    ]),
                    _ => return Err(error("invalidRequest", "invalid Remote grant preset")),
                };
                match input.request.get("manage") {
                    None | Some(Value::Bool(false)) => {}
                    Some(Value::Bool(true)) if input.request["preset"] == "Operator" => {
                        capabilities.as_array_mut().unwrap().push(json!("manage"));
                    }
                    _ => return Err(error("invalidRequest", "invalid Remote grant preset")),
                }
                let grants = config["deviceGrants"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                let previous = grants.iter().find(|grant| grant["devicePeerId"] == id);
                let revision = previous
                    .and_then(|grant| grant["revision"].as_u64())
                    .unwrap_or(0)
                    .checked_add(1)
                    .filter(|revision| *revision <= 9_007_199_254_740_991)
                    .context("invalid grant revision")?;
                let taken = grants
                    .iter()
                    .filter(|grant| grant["devicePeerId"] != id && grant["status"] != "revoked")
                    .filter_map(|grant| grant["displayName"].as_str())
                    .collect::<Vec<_>>();
                let mut name = pair.name.clone();
                if taken.contains(&name.as_str()) {
                    let base = pair.name.chars().take(74).collect::<String>();
                    for index in 2..=taken.len() + 2 {
                        let candidate = format!("{base} ({index})");
                        if !taken.contains(&candidate.as_str()) {
                            name = candidate;
                            break;
                        }
                    }
                }
                let mut grant = json!({"devicePeerId":id,"displayName":name,"projectIds":projects,"capabilities":capabilities,"revision":revision,"status":"active","pairedAt":now()});
                if let Some(kind) = pair.client_kind {
                    grant["clientKind"] = json!(kind);
                }
                let mut next = grants
                    .into_iter()
                    .filter(|grant| grant["devicePeerId"] != id)
                    .collect::<Vec<_>>();
                next.push(grant);
                config["deviceGrants"] = json!(next);
                if config
                    .get("relayLocal")
                    .and_then(|v| v.get("migratedToHosted"))
                    == Some(&json!(true))
                {
                    config["relayLocal"]["migratedToHosted"] = json!(false);
                }
            }
            "status" => return self.gateway_state(&input.source_id),
            "disable" => config["enabled"] = json!(false),
            "disableDirect" => config["directEnabled"] = json!(false),
            "enableDirect" => {
                config["directEnabled"] = json!(true);
                if self.gateway.direct.borrow().is_none() {
                    let root = input
                        .asset_root
                        .map(Ok)
                        .unwrap_or_else(|| asset_root(self))?;
                    let mut next =
                        prepare_direct(self.clone(), &config, &root)
                            .await
                            .map_err(|_| {
                                error(
                                    "invalidRequest",
                                    "Direct assets or listener are unavailable",
                                )
                            })?;
                    config["directPort"] = json!(next.handle.port());
                    next.transport = transport_key(&config, TransportKind::Direct);
                    prepared = Some(next);
                }
            }
            "relayRoomsList" => return self.list_bot_relay_rooms().await,
            "relayRoomRevoke" => {
                let room = input.request["room"]
                    .as_str()
                    .context("Remote room is missing")?;
                let (gw_url, token) = self
                    .bots
                    .active_session()?
                    .ok_or_else(|| error("not-logged-in", "请先登录 Bot 账号"))?;
                let relay_base = enrollment::bot_relay_base(&gw_url, None)?;
                let res = match enrollment::revoke_bot_room(&relay_base, &token, room).await {
                    Ok(res) => res,
                    Err(revoke_err) => {
                        // When the DELETE response is interrupted, verify authoritative room state
                        // once so an already-revoked active room still settles local enabled=false.
                        let already_revoked = enrollment::list_bot_rooms(&relay_base, &token)
                            .await
                            .ok()
                            .and_then(|list| {
                                list["rooms"].as_array().map(|rooms| {
                                    rooms.iter().any(|item| {
                                        item["room"].as_str() == Some(room)
                                            && item["status"].as_str() == Some("revoked")
                                    })
                                })
                            })
                            .unwrap_or(false);
                        if already_revoked {
                            json!({"revoked": true, "room": room})
                        } else {
                            return Err(revoke_err);
                        }
                    }
                };
                if config["room"].as_str() != Some(room) {
                    return Ok(res);
                }
                config["enabled"] = json!(false);
            }
            "enable" => {
                ensure!(
                    input.request["confirmed"] == true,
                    error("invalidRequest", "Relay confirmation is required")
                );
                let auth_mode = input
                    .request
                    .get("authMode")
                    .and_then(Value::as_str)
                    .unwrap_or("code");
                ensure!(
                    matches!(auth_mode, "code" | "bot"),
                    error("invalidRequest", "Unsupported Relay authMode")
                );
                if auth_mode == "bot" {
                    ensure!(
                        input.request.get("code").is_none(),
                        error("invalidRequest", "账号中继登记不需要一次性登记码")
                    );
                    let (gw_url, token, owner_user_id, start_epoch) = self
                        .bots
                        .active_session_with_owner()?
                        .ok_or_else(|| error("not-logged-in", "请先登录 Bot 账号"))?;
                    let relay = enrollment::bot_relay_base(&gw_url, input.request.get("relay"))?;
                    let mut reused_room: Option<(String, String)> = None;
                    // 若当前尚未启用此托管中继且本地存在同账号（或旧版缺 ownerUserId）缓存房间，
                    // 先向服务端核实归属与 active 状态：列表查询失败时 fail-closed 报错，绝不盲目新建重复房间。
                    if !(config["enabled"] == true && config["relay"] == relay)
                        && let Some((cand_room, cand_cap)) =
                            find_candidate_bot_profile(&config, &relay, &owner_user_id)
                    {
                        let list =
                            enrollment::list_bot_rooms(&relay, &token)
                                .await
                                .map_err(|_| {
                                    error(
                                        "enrollment-failed",
                                        "无法核实已有托管房间状态，请检查网络或 VPN 后重试",
                                    )
                                })?;
                        if enrollment::has_active_room(&list, &cand_room) {
                            reused_room = Some((cand_room, cand_cap));
                        }
                    }
                    if let Some((room, capability)) = reused_room {
                        ensure!(
                            self.bots.current_auth_epoch() == start_epoch,
                            error("stale-auth", "Bot 登录状态已变化，请重新开启中继")
                        );
                        config["room"] = json!(room);
                        config["capability"] = json!(capability);
                    } else {
                        let shared_intent = match begin_bot_enrollment_intent(
                            &self.home,
                            &input.request_id,
                            &relay,
                            &owner_user_id,
                            false,
                        ) {
                            Ok(intent) => intent,
                            Err(BotEnrollmentBeginError::InFlight) => {
                                return Err(error(
                                    "enrollment-failed",
                                    "托管中继正在登记中，请稍候完成后重试",
                                ));
                            }
                            Err(
                                BotEnrollmentBeginError::OutcomeUnknown
                                | BotEnrollmentBeginError::LedgerUnavailable,
                            ) => {
                                return Err(error(
                                    "enrollment-failed",
                                    "无法读取本机托管中继登记记录，请稍后重试",
                                ));
                            }
                        };
                        let label = input
                            .request
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| {
                                std::env::var("HOSTNAME")
                                    .or_else(|_| std::env::var("COMPUTERNAME"))
                                    .unwrap_or_else(|_| "AReaL Desktop".to_owned())
                            });
                        let label: String = label.chars().take(64).collect();
                        if let Err(err) = self.remote.begin_enrollment(
                            &input.request_id,
                            &input.source_id,
                            &self.identity,
                            &digest,
                            snapshot["revision"]
                                .as_u64()
                                .context("missing Remote revision")?,
                        ) {
                            clear_bot_enrollment_intent(&self.home, &shared_intent);
                            return Err(err);
                        }
                        match enrollment::register_with_bot_bearer(&relay, &token, &label).await {
                            Ok(enrollment::Outcome::Registered(registration)) => {
                                if self.bots.current_auth_epoch() != start_epoch {
                                    let _ = set_bot_enrollment_intent_state(
                                        &self.home,
                                        &shared_intent,
                                        "outcome_unknown",
                                    );
                                    self.remote.reject_enrollment(&input.request_id)?;
                                    return Err(error(
                                        "stale-auth",
                                        "Bot 登录状态已变化，请重新开启中继",
                                    ));
                                }
                                let _ = set_bot_enrollment_intent_state(
                                    &self.home,
                                    &shared_intent,
                                    "completed",
                                );
                                config["room"] = registration["room"].clone();
                                config["capability"] = registration["capability"].clone();
                            }
                            Ok(enrollment::Outcome::QuotaExceeded) => {
                                clear_bot_enrollment_intent(&self.home, &shared_intent);
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    "桌面房间数量已达上限，请先在「管理桌面房间」中撤销不用的房间后重试",
                                ));
                            }
                            Ok(enrollment::Outcome::Rejected) => {
                                clear_bot_enrollment_intent(&self.home, &shared_intent);
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    "账号中继登记失败，请检查 Bot 登录状态后重试",
                                ));
                            }
                            Ok(enrollment::Outcome::CertificateRejected(code)) => {
                                clear_bot_enrollment_intent(&self.home, &shared_intent);
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    format!(
                                        "Relay HTTPS 证书验证失败（{code}）。请检查证书域名、有效期和桌面进程信任的 CA。"
                                    ),
                                ));
                            }
                            Ok(enrollment::Outcome::ConnectFailed) => {
                                clear_bot_enrollment_intent(&self.home, &shared_intent);
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    "无法连接默认托管中继，请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继",
                                ));
                            }
                            Err(_) => {
                                let _ = set_bot_enrollment_intent_state(
                                    &self.home,
                                    &shared_intent,
                                    "outcome_unknown",
                                );
                                return Err(error(
                                    "enrollment-failed",
                                    "账号中继登记结果未知，请稍后核查房间列表",
                                ));
                            }
                        }
                        enrolled = true;
                    }
                    let room_val = config["room"].as_str().unwrap_or_default().to_owned();
                    let cap_val = config["capability"].as_str().unwrap_or_default().to_owned();
                    upsert_bot_profile(&mut config, &relay, &owner_user_id, &room_val, &cap_val);
                    config["relay"] = json!(relay);
                    config["relayProtocol"] = json!("areal.remote.v2");
                    if config["relayLocal"].is_object() {
                        config["relayLocal"]["enabled"] = json!(false);
                        config["relayLocal"]["migrationHandled"] = json!(true);
                        if config["relayLocal"]["migratedToHosted"] == true {
                            config["relayLocal"]["migratedToHosted"] = json!(false);
                        }
                    }
                } else {
                    let relay = enrollment::origin(&input.request["relay"])?;
                    if let Some(value) = input.request.get("code") {
                        let code = enrollment::code(value)?;
                        self.remote.begin_enrollment(
                            &input.request_id,
                            &input.source_id,
                            &self.identity,
                            &digest,
                            snapshot["revision"]
                                .as_u64()
                                .context("missing Remote revision")?,
                        )?;
                        match enrollment::register(&relay, code).await {
                            Ok(enrollment::Outcome::Registered(registration)) => {
                                config["room"] = registration["room"].clone();
                                config["capability"] = registration["capability"].clone();
                            }
                            Ok(
                                enrollment::Outcome::Rejected | enrollment::Outcome::QuotaExceeded,
                            ) => {
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    "Relay 登记失败，请检查 HTTPS 和登记码",
                                ));
                            }
                            Ok(enrollment::Outcome::CertificateRejected(code)) => {
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    format!(
                                        "Relay HTTPS 证书验证失败（{code}）。请检查证书域名、有效期和桌面进程信任的 CA。"
                                    ),
                                ));
                            }
                            Ok(enrollment::Outcome::ConnectFailed) => {
                                self.remote.reject_enrollment(&input.request_id)?;
                                return Err(error(
                                    "enrollment-failed",
                                    "Relay 连接失败，请检查网络和 HTTPS 地址",
                                ));
                            }
                            Err(_) => {
                                return Err(error(
                                    "enrollment-failed",
                                    "Relay 登记结果未知，请核查原请求；不会重复消费登记码",
                                ));
                            }
                        }
                        let mut profiles = config["relayProfiles"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default();
                        profiles.retain(|profile| profile["origin"] != relay);
                        profiles.push(json!({"origin":relay,"kind":"external","room":config["room"],"capability":config["capability"]}));
                        config["relayProfiles"] = json!(profiles);
                        config["relay"] = json!(relay);
                        config["relayProtocol"] = json!("areal.remote.v2");
                        enrolled = true;
                    } else {
                        ensure!(
                            config["relay"].as_str() == Some(relay.as_str())
                                && config["relayProtocol"] == "areal.remote.v2"
                                && config["room"].is_string()
                                && config["capability"].is_string(),
                            error("enrollment-required", "请使用管理员登记码登记此 Relay")
                        );
                    }
                }
                config["enabled"] = json!(true);
            }
            "revoke" | "renameDevice" | "updateGrant" => {
                let id = input.request["id"]
                    .as_str()
                    .context("Remote device is missing")?;
                let grant = config["deviceGrants"]
                    .as_array_mut()
                    .and_then(|grants| grants.iter_mut().find(|grant| grant["devicePeerId"] == id))
                    .context("Remote device is unavailable")?;
                if operation == "revoke" {
                    grant.as_object_mut().unwrap().remove("push");
                    grant["status"] = json!("revoked");
                    grant["revision"] = json!(
                        grant["revision"]
                            .as_u64()
                            .and_then(|revision| revision.checked_add(1))
                            .filter(|revision| *revision <= 9_007_199_254_740_991)
                            .context("invalid grant revision")?
                    );
                    grant["revokedAt"] = json!(now());
                } else {
                    ensure!(
                        grant["status"] != "revoked",
                        error("invalidRequest", "Remote device is revoked")
                    );
                    if operation == "renameDevice" {
                        let name = input.request["name"]
                            .as_str()
                            .context("Remote device name is missing")?
                            .trim();
                        ensure!(
                            !name.is_empty() && name.chars().count() <= 80,
                            error("invalidRequest", "Remote device name is invalid")
                        );
                        grant["displayName"] = json!(name);
                    } else {
                        let projects = grant_projects(&input.request)?;
                        let mut caps = match input.request["preset"].as_str() {
                            Some("Observer") => json!(["observe", "review"]),
                            Some("Operator") => json!([
                                "observe",
                                "review",
                                "submit",
                                "interrupt",
                                "answer",
                                "pauseTask"
                            ]),
                            _ => {
                                return Err(error("invalidRequest", "invalid Remote grant preset"));
                            }
                        };
                        match input.request.get("manage") {
                            None | Some(Value::Bool(false)) => {}
                            Some(Value::Bool(true)) if input.request["preset"] == "Operator" => {
                                caps.as_array_mut().unwrap().push(json!("manage"));
                            }
                            _ => {
                                return Err(error("invalidRequest", "invalid Remote grant preset"));
                            }
                        }
                        grant["projectIds"] = json!(projects);
                        grant["capabilities"] = caps;
                        grant["revision"] = json!(
                            grant["revision"]
                                .as_u64()
                                .and_then(|revision| revision.checked_add(1))
                                .filter(|revision| *revision <= 9_007_199_254_740_991)
                                .context("invalid grant revision")?
                        );
                        grant["status"] = json!("active");
                    }
                }
            }
            "forgetRevoked" => {
                let forgotten = config["deviceGrants"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|grant| grant["status"] == "revoked")
                    .filter_map(|grant| grant["devicePeerId"].as_str())
                    .map(str::to_owned)
                    .collect::<Vec<_>>();
                if let Some(grants) = config.get_mut("deviceGrants").and_then(Value::as_array_mut) {
                    grants.retain(|grant| !forgotten.iter().any(|id| grant["devicePeerId"] == *id));
                }
                if let Some(commands) = config.get_mut("pushCommands").and_then(Value::as_array_mut)
                {
                    commands.retain(|command| {
                        !forgotten.iter().any(|id| command["devicePeerId"] == *id)
                    });
                }
            }
            _ => {
                return Err(error(
                    "unsupportedCapability",
                    "Remote operation is unavailable",
                ));
            }
        }
        self.admission()?;
        let current = self
            .slots
            .borrow()
            .values()
            .map(|slot| slot.registration.clone())
            .collect::<Vec<_>>();
        let projects = self.migration.remote_projects(&input.source_id, &current)?;
        let replacement = json!({"requestId":input.request_id,"expectedGeneration":input.expected_generation,"expectedRevision":snapshot["revision"],"sourceId":input.source_id,"config":config,"controlDigest":digest});
        if enrolled {
            self.remote.commit_enrollment(
                replacement,
                &self.identity.generation,
                &self.migration,
                &projects,
            )?;
        } else {
            self.remote.dispatch(
                "remote.gateway.replace",
                replacement,
                "native-gateway-control",
                &self.identity.generation,
                &self.migration,
                &projects,
            )?;
        }

        if operation == "relayServiceStartLocal" {
            let source_store = self.local_relay_source(&input.source_id)?;
            let result = self
                .gateway
                .local_relay
                .start(&self.home, &self.bin, &config, source_store.as_ref())
                .await;
            self.changed();
            result?;
        }
        if operation == "relayServiceStopLocal"
            || (operation == "enable" && config["relayLocal"]["enabled"] != true)
        {
            let result = self.gateway.local_relay.stop().await;
            self.changed();
            result?;
        }
        if operation == "enable" || operation == "relayServiceStartLocal" || operation == "relayUse"
        {
            self.gateway.relay_reconnect.set(true);
        }
        if operation == "forgetRevoked" {
            for grant in snapshot["config"]["deviceGrants"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|grant| grant["status"] == "revoked")
            {
                if let Some(peer) = grant["devicePeerId"].as_str() {
                    self.gateway.last_seen.borrow_mut().remove(peer);
                }
            }
        }

        if let Some(next) = prepared {
            *self.gateway.direct.borrow_mut() = Some(next.handle.clone());
            *self.gateway.prepared_direct.borrow_mut() = Some(next);
        }
        if operation == "disableDirect" {
            self.gateway.direct_error.borrow_mut().clear();
            if let Some(handle) = self.gateway.direct.borrow_mut().take() {
                handle.stop();
            }
        }
        self.changed();
        if operation == "approve"
            && let Some(id) = input.request["id"].as_str()
            && let Some(pair) = self.gateway.pairs.borrow_mut().remove(id)
        {
            pair.signal.notify_one();
        }
        if operation == "disable" || operation == "disableDirect" {
            self.gateway.cancel_pair();
        }
        self.gateway.refresh_config(&config);
        self.gateway_state(&input.source_id)
    }
}

// 只从已认证的 Unix 管理连接或本机票据入口调用。主体来自票据，不能由请求指定。
impl Host {
    pub(in crate::server) async fn runtime_rpc(
        self: &Rc<Self>,
        method: &str,
        raw: Value,
        loopback: Option<RuntimeCaller<'_>>,
    ) -> Result<Value> {
        let status = self.runtime_control(method, raw.clone(), loopback)?;
        if method != "browser.runtime.status"
            || status["phase"] != "missing"
            || status["schedulePreflight"] == true
        {
            return Ok(status);
        }
        // 首次升级时可能尚未订阅任务列表。只读取所属项目的只读目录，禁止唤醒项目。
        let project = raw["context"]["projectId"].as_str();
        for registration in self.registrations() {
            let id = &registration.project_id;
            if project.is_some_and(|p| p != id) || self.schedules.suppressed(id) {
                continue;
            }
            if crate::server::schedules::enabled_catalog(&self.bin, &registration)
                .await
                .unwrap_or(false)
            {
                let mut current = self.runtime_control(method, raw, loopback)?;
                current["schedulePreflight"] = json!(current["phase"] == "missing");
                return Ok(current);
            }
        }
        self.runtime_control(method, raw, loopback)
    }
    pub(in crate::server) fn runtime_control(
        self: &Rc<Self>,
        method: &str,
        raw: Value,
        loopback: Option<RuntimeCaller<'_>>,
    ) -> Result<Value> {
        use crate::server::browser_service::{BrowserService, id, validate_uuid};
        use areal_protocol::host as protocol;
        let write = method != "browser.runtime.status";
        let desktop = matches!(loopback, Some((None, true, Some(ticket))) if ticket.electron(self));
        let (project, manage, principal, params, command) = if let Some((device, writable, _)) =
            loopback
        {
            macro_rules! check {
                ($ty:ty) => {
                    serde_json::from_value::<$ty>(raw.clone())
                        .map(drop)
                        .map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?
                };
            }
            match method {
                "browser.runtime.status" => check!(protocol::LoopbackBrowserRuntimeStatusRequest),
                "browser.runtime.install" => check!(protocol::LoopbackBrowserRuntimeInstallRequest),
                "browser.runtime.import" => check!(protocol::LoopbackBrowserRuntimeImportRequest),
                "browser.runtime.prune" => check!(protocol::LoopbackBrowserRuntimePruneRequest),
                "browser.runtime.cancel" => check!(protocol::LoopbackBrowserRuntimeCancelRequest),
                _ => anyhow::bail!("INVALID_PARAMS"),
            }
            let ctx = &raw["context"];
            let project = id(&ctx["projectId"])?;
            let service = id(&ctx["serviceGeneration"])?;
            ensure!(
                raw["version"] == 1
                    && raw["method"] == method
                    && ctx["gatewayGeneration"] == self.identity.generation
                    && ctx["grantRevision"] == 0
                    && self.ready_generation(project).as_deref() == Some(service),
                "RESYNC_REQUIRED"
            );
            ensure!(
                device.is_none_or(|d| self.loopback.browser_permits(d, "observe")),
                "FORBIDDEN"
            );
            let manage = writable
                && device
                    .is_none_or(|d| BrowserService::runtime_permitted(self, project, service, d));
            (
                project,
                manage,
                device.unwrap_or("desktop"),
                &raw["params"],
                &raw["commandId"],
            )
        } else {
            self.generation(id(&raw["expectedGeneration"])?)?;
            ("", true, "unix", &raw, &raw["commandId"])
        };
        let fields = params.as_object().context("INVALID_PARAMS")?;
        ensure!(
            fields.keys().all(|k| match k.as_str() {
                "expectedGeneration" => loopback.is_none(),
                "commandId" => loopback.is_none() && write,
                "userIntent" => write,
                "archive" | "descriptor" => method == "browser.runtime.import",
                "mirror" => method == "browser.runtime.install",
                "trigger" => loopback.is_some() && method == "browser.runtime.install",
                "operationId" => method == "browser.runtime.cancel",
                _ => false,
            }),
            "INVALID_PARAMS"
        );
        let service = self.browsers();
        if write {
            self.admission()?;
            let background = params.get("trigger").is_some();
            ensure!(manage, "FORBIDDEN");
            if background {
                ensure!(
                    desktop && params["trigger"] == "desktopPrefetch" && fields.len() == 1,
                    "FORBIDDEN"
                );
            } else {
                ensure!(params["userIntent"] == true, "FORBIDDEN");
            }
            let command = validate_uuid(command)?;
            if method == "browser.runtime.import" {
                for field in ["archive", "descriptor"] {
                    ensure!(
                        params[field].as_str().is_some_and(
                            |s| s.len() <= 4096 && std::path::Path::new(s).is_absolute()
                        ),
                        "INVALID_PARAMS"
                    );
                }
            }
            if let Some(mirror) = params.get("mirror") {
                ensure!(
                    mirror
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 2048),
                    "INVALID_PARAMS"
                );
            }
            let (digest, previous) = self.accepted(
                command,
                method,
                &json!([principal, raw["context"], params]),
                project,
            )?;
            if previous.is_none() {
                let result = match method {
                    "browser.runtime.install" | "browser.runtime.import" if service.enabled() => {
                        Ok(())
                    }
                    "browser.runtime.install" | "browser.runtime.import" => {
                        service.start_runtime(self, command.into(), params.clone(), digest.clone())
                    }
                    "browser.runtime.cancel" => validate_uuid(&params["operationId"])
                        .and_then(|op| service.cancel_runtime(op)),
                    "browser.runtime.prune" => service.prune_runtime(self),
                    _ => anyhow::bail!("INVALID_PARAMS"),
                };
                if result.is_err()
                    || !matches!(method, "browser.runtime.install" | "browser.runtime.import")
                    || service.enabled()
                {
                    self.finish_runtime(command, &digest, result.is_ok())?;
                }
                result?;
            } else {
                ensure!(
                    previous.as_ref().is_some_and(|r| r["state"] != "blocked"),
                    "blocked"
                );
            }
        }
        // 目录没有静态工具依赖标记。对已启用的定时任务保守提示，不从自然语言推断工具使用。
        let warning = self
            .schedules
            .task_rows
            .borrow()
            .iter()
            .any(|(name, (_, rows))| {
                (project.is_empty() || name == project)
                    && rows
                        .iter()
                        .any(|r| r["mode"] == "scheduled" && r["enabled"] != false)
            });
        let mut projection = service.runtime_projection(self, manage, warning)?;
        if desktop && manage && service.can_prefetch(self)? {
            projection["canPrefetch"] = json!(true);
        }
        Ok(projection)
    }
    pub(in crate::server) fn finish_runtime(&self, id: &str, digest: &str, ok: bool) -> Result<()> {
        let mut record = self.receipt(id)?.context("missing runtime admission")?;
        ensure!(
            record.digest == digest && record.receipt["generation"] == self.identity.generation,
            "RESYNC_REQUIRED"
        );
        record.receipt["state"] = json!(if ok { "completed" } else { "blocked" });
        self.save(id, digest, &record.receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_link_marks_local_relay_with_local_1_and_leaves_https_clean() {
        let local = json!({
            "relay": "http://192.168.1.10:47820",
            "room": "a".repeat(64),
            "relayLocal": { "enabled": true, "origin": "http://192.168.1.10:47820", "port": 47820 }
        });
        let (origin, frag) =
            pair_link_parts(&local, "host-id", &"b".repeat(64), "relay", None, None).unwrap();
        assert_eq!(origin, "http://192.168.1.10:47820");
        assert!(frag.contains("local=1"));

        let mut pinned = local.clone();
        pinned["relay"] = json!("https://192.0.2.12:47820");
        pinned["relayLocal"]["origin"] = pinned["relay"].clone();
        assert!(pair_link_parts(&pinned, "host-id", &"b".repeat(64), "relay", None, None).is_err());
        let pin = "c".repeat(64);
        let (_, frag) = pair_link_parts(
            &pinned,
            "host-id",
            &"b".repeat(64),
            "relay",
            None,
            Some(&pin),
        )
        .unwrap();
        assert!(frag.contains(&format!("local=1&cert={pin}")));

        let external = json!({
            "relay": "https://relay.example",
            "room": "a".repeat(64),
            "relayLocal": { "enabled": false, "origin": "http://192.168.1.10:47820", "port": 47820 }
        });
        let (origin, frag) =
            pair_link_parts(&external, "host-id", &"b".repeat(64), "relay", None, None).unwrap();
        assert_eq!(origin, "https://relay.example");
        assert!(!frag.contains("local=1"));
    }
}
