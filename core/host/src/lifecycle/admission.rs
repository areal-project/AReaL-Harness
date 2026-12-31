//! 仅使用已协商的 v1 控制接口。应用更新不要求常驻 Host 同步换代。
use super::*;

pub(super) struct Live {
    pub client: Client,
    pub hello: Value,
    pub managed: bool,
}

impl Live {
    pub async fn connect(home: &Path) -> Result<Self> {
        let client = Client::discover(home.to_owned())?;
        Self::authenticate(client).await
    }

    async fn authenticate(client: Client) -> Result<Self> {
        let client = client.with_stop_blockers();
        let hello = client.lifecycle_hello().await?;
        let id = client.identity();
        ensure!(
            hello["version"] == VERSION
                && hello.get("protocolMajor").is_none_or(|v| *v == VERSION)
                && hello["capabilities"].is_array()
                && id.pid > 1
                && hello["pid"] == id.pid
                && hello["executableVersion"] == id.executable_version
                && hello["executableDigest"].as_str() == id.executable_digest.as_deref(),
            wire::error("HOST_IDENTITY_CHANGED", "Host identity or protocol changed")
        );
        let managed = crate::ServiceInstallation::status(client.home())?["installed"] == true;
        if managed {
            ensure!(
                crate::service_run::ServiceRun::is_managed_process(client.home(), id.pid)?,
                "installed service does not own this Host"
            );
        }
        Ok(Self {
            client,
            hello,
            managed,
        })
    }

    pub fn supports(&self, name: &str) -> bool {
        self.hello["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|v| v == name))
    }

    pub fn target(&self) -> Value {
        let id = self.client.identity();
        let mut target = json!({"home":self.client.home(),"hostId":id.host_id,"generation":id.generation,
            "pid":id.pid,"managed":self.managed,"version":id.executable_version,
            "runtimeMetadata":self.supports("runtimeMetadataV1")});
        for key in ["appRunId", "executableDigest", "bundleDigest"] {
            if !self.hello[key].is_null() {
                target[key] = self.hello[key].clone();
            }
        }
        target
    }

    pub fn expected(&self, expected: &Option<(Uuid, Uuid)>) -> Result<()> {
        if let Some((host, generation)) = expected {
            let id = self.client.identity();
            ensure!(
                id.host_id == host.to_string() && id.generation == generation.to_string(),
                wire::error("HOST_IDENTITY_CHANGED", "Host changed after confirmation")
            );
        }
        Ok(())
    }

    pub async fn admission(&self) -> Result<Value> {
        for cap in [
            "projects",
            "credentialVault",
            "submissionJournal",
            "remoteGatewayV1",
            "scheduledActivation",
            "scheduledPreparation",
            "stopOperations",
            "stopStateV1",
            "updates",
            "runtimeMetadataV1",
        ] {
            if !self.supports(cap) {
                return Ok(
                    json!({"attachable":false,"blocker":{"reason":"missingCapability","capability":cap}}),
                );
            }
        }
        self.lifecycle_admission().await
    }

    pub async fn stop_state(&self) -> Result<Value> {
        ensure!(
            self.supports("stopStateV1"),
            wire::error("CAPABILITY_UNAVAILABLE", "missing stop state")
        );
        let state: Value = self.client.call("host.stopState", json!({})).await?;
        let id = self.client.identity();
        ensure!(
            state["hostId"] == id.host_id && state["generation"] == id.generation,
            wire::error("HOST_IDENTITY_CHANGED", "Host state changed")
        );
        Ok(state["state"].clone())
    }

    // 安装只检查对端实际提供的停止和更新状态，不要求完整的桌面连接能力。
    pub async fn lifecycle_admission(&self) -> Result<Value> {
        let update = if self.supports("updates") {
            self.client.update_status().await?
        } else {
            Value::Null
        };
        let state = if self.supports("stopStateV1") {
            self.stop_state().await?
        } else {
            Value::Null
        };
        let id = self.client.identity();
        let mut result = json!({"attachable":true,"stopState":state,"update":update});
        let stopping = self.supports("stopStateV1") && state != "attachable";
        if stopping
            || (self.supports("updates") && !inactive_update(&update, &id.host_id, &id.generation))
        {
            result["attachable"] = json!(false);
            result["blocker"] =
                json!({"reason":if stopping {"stopPending"} else {"updatePending"}});
        }
        Ok(result)
    }

    pub async fn attachable(&self) -> Result<()> {
        let view = self.admission().await?;
        ensure!(
            view["blocker"]["reason"] != "missingCapability",
            wire::error("CAPABILITY_UNAVAILABLE", "Host lacks attachment capability")
        );
        ensure!(
            view["attachable"] == true,
            wire::error("LIFECYCLE_INCOMPLETE", "Host is stopping or updating")
        );
        Ok(())
    }

    /// Admission check for `C2` Branch 2 (first-transition launcher handover of an un-staged
    /// older app-bundled running Host): enforces external-owner (`appRunId == null`), unmanaged
    /// service (`!managed`), `stopOperations` support, and clean attachable stop/update state.
    pub async fn attachable_for_first_transition(&self) -> Result<()> {
        ensure!(
            !self.managed,
            wire::error("invalidUpdateTarget", "installed service owns Host")
        );
        ensure!(
            self.hello["appRunId"].is_null(),
            wire::error(
                "invalidUpdateTarget",
                "external owner holds this Host; quit owner before upgrading"
            )
        );
        ensure!(
            self.supports("stopOperations"),
            wire::error("CAPABILITY_UNAVAILABLE", "Host lacks stop capability")
        );
        let view = self.lifecycle_admission().await?;
        ensure!(
            view["attachable"] == true,
            wire::error("LIFECYCLE_INCOMPLETE", "Host is stopping or updating")
        );
        Ok(())
    }

    pub fn staged(&self) -> Result<bool> {
        if self.hello["stagedRuntime"] != true {
            ensure!(
                self.hello["bundleDigest"].is_null(),
                "invalid runtime metadata"
            );
            return Ok(false);
        }
        ensure!(
            self.supports("runtimeMetadataV1"),
            wire::error("CAPABILITY_UNAVAILABLE", "missing staged metadata")
        );
        let id = self.client.identity();
        ensure!(
            !self.managed
                && self.hello["appRunId"].is_null()
                && self.hello["runtimeVersion"] == id.executable_version
                && ["bundleDigest", "executableDigest"].iter().all(|key| {
                    self.hello[*key]
                        .as_str()
                        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                }),
            wire::error("HOST_IDENTITY_CHANGED", "invalid staged metadata")
        );
        Ok(true)
    }

    pub async fn runtime(&self) -> Result<Option<PathBuf>> {
        if !self.staged()? {
            return Ok(None);
        }
        let checked = crate::verify_runtime(self.client.home()).await?;
        let id = self.client.identity();
        ensure!(
            checked["bundleDigest"] == self.hello["bundleDigest"]
                && checked["version"] == id.executable_version,
            wire::error("HOST_IDENTITY_CHANGED", "staged Host changed")
        );
        let path = PathBuf::from(
            checked["executable"]
                .as_str()
                .context("missing runtime executable")?,
        );
        ensure!(
            path.canonicalize()? == path
                && Some(storage::file_digest(&path)?) == id.executable_digest,
            wire::error("HOST_IDENTITY_CHANGED", "staged executable changed")
        );
        Ok(Some(path))
    }
}

fn inactive_update(update: &Value, host: &str, generation: &str) -> bool {
    let op = &update["operation"];
    if update["restartPending"] == false {
        return op.is_null() || matches!(op["state"].as_str(), Some("blocked" | "completed"));
    }
    update["restartPending"] == true
        && op["version"] == VERSION
        && op["method"] == "host.update"
        && op["hostId"] == host
        && op["generation"] == generation
        && op["targetVersion"] == update["targetVersion"]
        && update["targetVersion"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        && ["prepareRequestId", "requestId"]
            .iter()
            .zip([update, op])
            .all(|(key, v)| v[*key].as_str().is_some_and(|s| !s.is_empty()))
        && ((op["action"] == "prepare"
            && op["state"] == "prepared"
            && op["requestId"] == update["prepareRequestId"]
            && op.get("stopRequestId").is_none())
            || (op["action"] == "apply"
                && op["state"] == "blocked"
                && op["requestId"] != update["prepareRequestId"]
                && op["stopRequestId"].as_str().is_some_and(|s| !s.is_empty())))
}

pub(super) fn absent(e: &anyhow::Error) -> bool {
    e.downcast_ref::<std::io::Error>().is_some_and(|e| {
        matches!(
            e.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
        )
    })
}

pub(super) async fn ensure_running(
    home: &Path,
    existing: Option<Live>,
    attach_only: bool,
) -> Result<Live> {
    let managed = crate::ServiceInstallation::status(home)?["installed"] == true;
    let live = if let Some(live) = existing {
        live
    } else {
        loop {
            match Live::connect(home).await {
                Ok(live) => break live,
                Err(e) if absent(&e) => {
                    // 认证材料缺失不是缺席证据。只有描述或 socket 消失且命名锁可用时才能启动。
                    if crate::launch_available(home).await? {
                        ensure!(
                            !attach_only,
                            wire::error("credentialHostRestartRequired", "Host launch is disabled")
                        );
                        let client =
                            Client::launch_at(home.to_owned(), Duration::from_secs(120)).await?;
                        break Live::authenticate(client).await?;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(e) => return Err(e),
            }
        }
    };
    ensure!(managed == live.managed, "service installation changed");
    live.attachable().await?;
    Ok(live)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_matching_inactive_offers_allow_attachment() {
        let mut update = json!({"restartPending":true,"targetVersion":"2","prepareRequestId":"p","operation":{
            "version":1,"method":"host.update","hostId":"h","generation":"g","targetVersion":"2","action":"prepare","state":"prepared","requestId":"p"}});
        assert!(inactive_update(&update, "h", "g"));
        assert!(!inactive_update(&update, "h", "other"));
        update["operation"]["action"] = json!("apply");
        update["operation"]["requestId"] = json!("a");
        update["operation"]["state"] = json!("blocked");
        assert!(!inactive_update(&update, "h", "g"));
        update["operation"]["stopRequestId"] = json!("s");
        assert!(inactive_update(&update, "h", "g"));
        update["operation"]["state"] = json!("acceptedPending");
        assert!(!inactive_update(&update, "h", "g"));
    }
}
