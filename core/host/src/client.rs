use crate::{
    Activity, HostIdentity, HostStatus, LaunchInputs, OpenResult, ProjectRegistration,
    ResolveProject, StopStrategy, VERSION, wire,
};
use anyhow::{Context, Result, ensure};
use areal_local_service::{native_process::TrustedCommand, storage};
use areal_protocol::local::{hello_matches, peer_matches};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::BufReader, net::UnixStream};

#[derive(Clone)]
pub struct Client {
    home: PathBuf,
    identity: HostIdentity,
    lifecycle: bool,
    stop_blockers: bool,
    stop_diagnostics: bool,
}
impl Client {
    /// 协商停止阻塞回执，仅新调用方消费新增的结构化拒绝。
    pub fn with_stop_blockers(mut self) -> Self {
        self.stop_blockers = true;
        self
    }

    pub fn with_lifecycle_v2(mut self) -> Self {
        self.lifecycle = true;
        self.with_stop_blockers()
    }

    pub fn with_stop_diagnostics(mut self) -> Self {
        self.stop_diagnostics = true;
        self.with_stop_blockers()
    }

    pub async fn browser_runtime(&self, method: &str, mut params: Value) -> Result<Value> {
        ensure!(
            method.starts_with("browser.runtime.") && params.is_object(),
            "Invalid runtime request"
        );
        params["expectedGeneration"] = json!(self.identity.generation);
        self.call(method, params).await
    }
    pub async fn schedule(&self, method: &str, params: Value) -> Result<Value> {
        anyhow::ensure!(method.starts_with("schedules."));
        self.call(method, params).await
    }
    pub async fn tasks_read(&self, params: Value) -> Result<Value> {
        self.call("tasks.read", params).await
    }
    pub async fn tasks_command(&self, params: Value) -> Result<Value> {
        self.call("tasks.command", params).await
    }
    pub async fn worktree_read(&self, params: Value) -> Result<Value> {
        self.call("worktree.read", params).await
    }
    pub async fn worktree_command(&self, command_id: &str, params: Value) -> Result<Value> {
        self.call(
            "worktree.command",
            json!({"commandId":command_id,"request":params}),
        )
        .await
    }
    pub async fn bots_read(&self, params: Value) -> Result<Value> {
        self.call("bots.read", params).await
    }
    pub async fn bots_command(&self, params: Value) -> Result<Value> {
        self.call("bots.command", params).await
    }

    pub fn identity(&self) -> &HostIdentity {
        &self.identity
    }
    pub fn version_notice(&self) -> Option<String> {
        version_notice(&self.identity.executable_version, env!("CARGO_PKG_VERSION"))
    }
    pub async fn connect() -> Result<Self> {
        Self::connect_at(areal_local_service::raw_home()?).await
    }
    pub async fn connect_at(home: PathBuf) -> Result<Self> {
        let client = Self::discover(home)?;
        client.connection().await?;
        Ok(client)
    }

    pub(crate) fn discover(home: PathBuf) -> Result<Self> {
        let raw_meta = std::fs::symlink_metadata(&home)?;
        ensure!(raw_meta.is_dir(), "Host home must not be a symbolic link");
        let home = storage::canonical_pending(&home)?;
        for directory in [&home, &home.join("host")] {
            let metadata = std::fs::symlink_metadata(directory)?;
            ensure!(
                metadata.is_dir()
                    && metadata.uid() == unsafe { libc::geteuid() }
                    && metadata.mode() & 0o077 == 0,
                "Host discovery directory must be private and owned by this user"
            );
        }
        let binding: crate::auth_binding::Binding =
            storage::read(&home.join("host/auth-binding.json"))?;
        let token: String = storage::read(&home.join("host/auth.json"))?;
        let identity = binding.verify(
            &home,
            &storage::open_private(&home.join("host.lock"), false)?,
            &token,
        )?;
        ensure!(identity.version == VERSION, "invalid Host descriptor");
        Ok(Self {
            home,
            identity,
            lifecycle: false,
            stop_blockers: false,
            stop_diagnostics: false,
        })
    }
    pub async fn connect_or_start() -> Result<Self> {
        Self::connect_or_start_at(areal_local_service::raw_home()?).await
    }
    pub async fn connect_or_start_at(home: PathBuf) -> Result<Self> {
        crate::convergence::check_installed_home_for(&home)?;
        if let Ok(client) = Self::connect_at(home.clone()).await {
            if let Some(notice) = client.version_notice() {
                eprintln!("{notice}");
            }
            return Ok(client);
        }
        Self::launch_at(home, Duration::from_secs(15)).await
    }

    pub(crate) async fn launch_at(home: PathBuf, budget: Duration) -> Result<Self> {
        let binary = std::env::current_exe()?.canonicalize()?;
        Self::launch_executable_with_args_at(home, &binary, &["host", "run"], budget).await
    }

    pub(crate) async fn launch_executable_at(
        home: PathBuf,
        binary: &Path,
        budget: Duration,
    ) -> Result<Self> {
        Self::launch_executable_with_args_at(home, binary, &["host", "run"], budget).await
    }

    pub(crate) async fn launch_executable_with_args_at(
        home: PathBuf,
        binary: &Path,
        args: &[&str],
        budget: Duration,
    ) -> Result<Self> {
        let home = storage::prepare_host_home(&home)?;
        let binary = binary.canonicalize()?;
        let mut command = TrustedCommand::persistent(&binary)?;
        command.env_clear();
        for (name, value) in host_spawn_environment(&home, std::env::vars_os()) {
            command.env(name, value);
        }
        command
            .args(args)
            .env(crate::service_run::AUTOMATIC_START, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(storage::open_rotating_log(
                &home.join("host.log"),
                2 * 1024 * 1024,
                3,
            )?)
            .kill_on_drop(false);
        let mut child = command.spawn().await?;
        drop(command);
        let deadline = tokio::time::Instant::now() + budget;
        loop {
            if let Ok(client) = Self::connect_at(home.clone()).await {
                tokio::spawn(async move {
                    let _ = child.wait().await;
                });
                if let Some(notice) = client.version_notice() {
                    eprintln!("{notice}");
                }
                return Ok(client);
            }
            if let Some(status) = child.try_wait()? {
                ensure!(
                    status.success() || status.code() == Some(73),
                    "Host launch failed: {status}; {}",
                    crate::diagnostics::launch_failure_hint(&home)
                );
            }
            ensure!(
                tokio::time::Instant::now() < deadline,
                wire::error(
                    "TIMEOUT",
                    format!(
                        "Host startup timed out; {}",
                        crate::diagnostics::launch_failure_hint(&home)
                    )
                )
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    async fn connection(&self) -> Result<BufReader<UnixStream>> {
        Ok(self.handshake().await?.0)
    }
    pub(crate) async fn handshake(&self) -> Result<(BufReader<UnixStream>, Value)> {
        self.hello(&[]).await
    }

    pub(crate) async fn lifecycle_hello(&self) -> Result<Value> {
        Ok(self.hello(&["runtimeMetadataV1"]).await?.1)
    }

    async fn hello(&self, extra: &[&str]) -> Result<(BufReader<UnixStream>, Value)> {
        let meta = std::fs::symlink_metadata(&self.identity.socket_path)?;
        ensure!(
            std::os::unix::fs::FileTypeExt::is_socket(&meta.file_type())
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.mode() & 0o077 == 0,
            "invalid Host socket permissions"
        );
        let token: String = storage::read(&self.identity.auth_file).map_err(|e| {
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                wire::error("HOST_IDENTITY_CHANGED", "missing Host credentials")
            } else {
                e
            }
        })?;
        let stream = UnixStream::connect(&self.identity.socket_path).await?;
        let peer = stream.peer_cred()?;
        ensure!(
            peer_matches(
                unsafe { libc::geteuid() },
                self.identity.pid,
                peer.uid(),
                peer.pid()
            ),
            "invalid Host peer"
        );
        let mut connection = BufReader::new(stream);
        let mut capabilities = vec![
            "projects",
            "stopOperations",
            "browserRuntimeV1",
            "providerSetupV1",
        ];
        capabilities.extend_from_slice(extra);
        if self.lifecycle {
            capabilities.push("lifecycleV2");
        }
        if self.stop_blockers {
            capabilities.push("stopBlockersV1");
            if self.stop_diagnostics {
                capabilities.push("stopDiagnosticsV1");
            }
        }
        wire::write(connection.get_mut(),&json!({"version":VERSION,"id":"hello","method":"hello","params":{"protocolVersions":[VERSION],"capabilities":capabilities,"authToken":token}})).await?;
        let response = tokio::time::timeout(Duration::from_secs(10), wire::read(&mut connection))
            .await??
            .context("Host closed handshake")?;
        let result = response_result(response, "hello")?;
        ensure!(
            hello_matches(&result, &self.identity.host_id, &self.identity.generation),
            "Host generation changed; reconnect before a new operation"
        );
        Ok((connection, result))
    }
    /// Upgrade a dedicated, authenticated Host connection. Only the Host dials Core.
    pub async fn project_stream(
        &self,
        project_id: &str,
        identity: &areal_protocol::service::Identity,
    ) -> Result<tokio_tungstenite::WebSocketStream<BufReader<UnixStream>>> {
        let connection = self
            .open_stream(json!({"projectId":project_id, "identity":identity}))
            .await?;
        Self::upgrade_stream(connection).await
    }

    /// The Host owns the staging directory before the first file is written.
    pub async fn ephemeral_stream(
        &self,
        prepare: impl FnOnce(&Path) -> Result<ResolveProject>,
    ) -> Result<tokio_tungstenite::WebSocketStream<BufReader<UnixStream>>> {
        let mut connection = self.open_stream(json!({"ephemeral":true})).await?;
        let stage = tokio::time::timeout(Duration::from_secs(10), wire::read(&mut connection))
            .await??
            .context("Host disconnected before ephemeral launch")?;
        let directory: PathBuf = serde_json::from_value(stage["stagingDir"].clone())?;
        ensure!(
            directory.parent() == Some(self.home()),
            "unexpected Host staging directory"
        );
        let input = prepare(&directory)?;
        wire::write(
            connection.get_mut(),
            &json!({"inputs":input.launch_inputs, "credentials":input.credentials}),
        )
        .await?;
        Self::upgrade_stream(connection).await
    }

    async fn open_stream(&self, params: Value) -> Result<BufReader<UnixStream>> {
        let (mut connection, hello) = self.hello(&["projectStreamV1"]).await?;
        ensure!(
            hello["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|v| v == "projectStreamV1")),
            "Host lacks projectStreamV1, restart the local Host before connecting"
        );
        wire::write(
            connection.get_mut(),
            &json!({
                "version":VERSION, "id":"stream", "method":"project.stream",
                "params":params
            }),
        )
        .await?;
        Ok(connection)
    }

    async fn upgrade_stream(
        mut connection: BufReader<UnixStream>,
    ) -> Result<tokio_tungstenite::WebSocketStream<BufReader<UnixStream>>> {
        use tokio_tungstenite::{
            WebSocketStream,
            tungstenite::protocol::{Role, WebSocketConfig},
        };
        let response = tokio::time::timeout(Duration::from_secs(15), wire::read(&mut connection))
            .await??
            .context("Host disconnected while opening project stream")?;
        response_result(response, "stream")?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
            .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));
        Ok(WebSocketStream::from_raw_socket(connection, Role::Client, Some(config)).await)
    }

    pub(crate) async fn call<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T> {
        let (mut connection, hello) = self.handshake().await?;
        if method.starts_with("setup.") {
            ensure!(
                hello["capabilities"]
                    .as_array()
                    .is_some_and(|caps| caps.iter().any(|v| v == "providerSetupV1")),
                RemoteError {
                    code: "capabilityRequired".into(),
                    message: "Host lacks providerSetupV1, upgrade the Host before saving".into()
                }
            );
        }
        let id = uuid::Uuid::new_v4().to_string();
        wire::write(
            connection.get_mut(),
            &json!({"version":VERSION,"id":id,"method":method,"params":params}),
        )
        .await?;
        let response = wire::read(&mut connection)
            .await?
            .context("Host disconnected; reconcile the original requestId before any retry")?;
        Ok(serde_json::from_value(response_result(response, &id)?)?)
    }
    pub async fn setup_receipt(&self, request_id: &str) -> Result<Value> {
        wire::request_id(request_id)?;
        let receipt: Value = tokio::time::timeout(
            Duration::from_secs(10),
            self.call("setup.receipt", json!({"requestId":request_id})),
        )
        .await??;
        ensure!(receipt["requestId"] == request_id, "wrong setup receipt");
        Ok(receipt)
    }
    pub async fn commit_setup(
        &self,
        input: areal_protocol::host::LocalSetupCommitParams,
    ) -> Result<Value> {
        let id = input.request_id.clone();
        wire::request_id(&id)?;
        let params = serde_json::to_value(input)?;
        let result = tokio::time::timeout(
            Duration::from_secs(120),
            self.call::<Value>("setup.commit", params),
        )
        .await;
        let receipt = match result {
            Ok(Ok(reply)) => reply,
            Ok(Err(e))
                if e.downcast_ref::<RemoteError>()
                    .is_some_and(|e| e.code != "internalError") =>
            {
                return Err(e);
            }
            _ => {
                // 已派发后只能查原操作，不能在重连时重发密钥。
                let query = async {
                    Self::connect_at(self.home.clone())
                        .await?
                        .setup_receipt(&id)
                        .await
                };
                query
                    .await
                    .unwrap_or_else(|_| json!({"requestId":id,"state":"unknown"}))
            }
        };
        ensure!(
            receipt["requestId"] == id
                && (receipt["state"] == "unknown"
                    || receipt["generation"] == self.identity.generation),
            "wrong setup receipt"
        );
        Ok(receipt)
    }
    pub async fn web_endpoint(&self) -> Result<areal_protocol::host::LoopbackEndpoint> {
        self.call("web.endpoint", json!({})).await
    }
    pub async fn approve_browser(
        &self,
        request_id: &str,
    ) -> Result<areal_protocol::host::LocalWebApproveResult> {
        self.call(
            "web.approve",
            json!({"requestId":request_id,"expectedGeneration":self.identity.generation}),
        )
        .await
    }
    pub async fn approve_browser_with_scopes(
        &self,
        request_id: &str,
        scopes: &[&str],
    ) -> Result<areal_protocol::host::LocalWebApproveResult> {
        self.call("web.approve", json!({"requestId":request_id,"expectedGeneration":self.identity.generation,"scopes":scopes})).await
    }
    pub async fn browser_devices(&self) -> Result<areal_protocol::host::LocalWebDevicesResult> {
        self.call("web.devices", json!({})).await
    }
    pub async fn revoke_browser(
        &self,
        device_id: &str,
    ) -> Result<areal_protocol::host::LocalWebRevokeResult> {
        self.call(
            "web.revoke",
            json!({"deviceId":device_id,"expectedGeneration":self.identity.generation}),
        )
        .await
    }
    pub async fn status(&self) -> Result<HostStatus> {
        self.lifecycle_view("host.status").await
    }
    pub async fn activity(&self) -> Result<Activity> {
        self.lifecycle_view("host.activity").await
    }
    async fn lifecycle_view<T: serde::de::DeserializeOwned>(&self, method: &str) -> Result<T> {
        let mut result: Value = self.call(method, json!({})).await?;
        if let Some(fields) = result.as_object_mut() {
            for field in [
                "livePhase",
                "operationOutcome",
                "blocksLifecycle",
                "blockScope",
                "observationGeneration",
                "outstandingTarget",
                "lifecycleAction",
                "workspaceUnavailable",
                "degradedDomains",
            ] {
                fields.remove(field);
            }
        }
        Ok(serde_json::from_value(result)?)
    }
    pub async fn diagnostics_collect(&self) -> Result<Value> {
        self.call("diagnostics.collect", json!({})).await
    }
    pub async fn diagnostics_health_summary(&self) -> Result<Value> {
        self.call("diagnostics.healthSummary", json!({})).await
    }
    pub async fn release_when_unused(&self, request_id: &str) -> Result<Value> {
        self.call(
            "host.release",
            json!({"requestId":request_id,"expectedGeneration":self.identity.generation}),
        )
        .await
    }
    pub async fn update_status(&self) -> Result<Value> {
        self.call("host.updateStatus", json!({})).await
    }
    pub async fn prepare_update(
        &self,
        request_id: &str,
        expected_generation: &str,
        target_version: &str,
    ) -> Result<Value> {
        self.call("host.update", json!({"requestId":request_id,"expectedGeneration":expected_generation,"action":"prepare","targetVersion":target_version})).await
            .with_context(|| format!("host.update prepare requestId {request_id}; query the original operation after a lost reply"))
    }
    pub async fn apply_update(
        &self,
        request_id: &str,
        expected_generation: &str,
        target_version: &str,
        strategy: StopStrategy,
    ) -> Result<Value> {
        self.call("host.update", json!({"requestId":request_id,"expectedGeneration":expected_generation,"action":"apply","targetVersion":target_version,"strategy":strategy})).await
            .with_context(|| format!("host.update apply requestId {request_id}; query the original operation after a lost reply"))
    }
    pub async fn list(&self) -> Result<Vec<ProjectRegistration>> {
        let result: Value = self.call("projects.list", json!({})).await?;
        Ok(serde_json::from_value(result["projects"].clone())?)
    }
    pub async fn register(
        &self,
        request_id: &str,
        registration: ProjectRegistration,
    ) -> Result<ProjectRegistration> {
        let result:Value=self.call("projects.register",json!({"requestId":request_id,"expectedGeneration":self.identity.generation,"registration":registration})).await.with_context(||format!("projects.register requestId {request_id}; use host.operation to reconcile a lost response"))?;
        Ok(serde_json::from_value(result["registration"].clone())?)
    }
    pub async fn bind_registration(
        &self,
        request_id: &str,
        registration: ProjectRegistration,
    ) -> Result<ProjectRegistration> {
        let result:Value=self.call("projects.register",json!({"requestId":request_id,"expectedGeneration":self.identity.generation,"registration":registration,"bindExisting":true})).await.with_context(||format!("projects.register requestId {request_id}; use host.operation to reconcile a lost response"))?;
        Ok(serde_json::from_value(result["registration"].clone())?)
    }
    pub async fn ensure(
        &self,
        request_id: &str,
        project_id: &str,
        launch_inputs: Option<LaunchInputs>,
        credentials: BTreeMap<String, String>,
    ) -> Result<OpenResult> {
        self.ensure_with_restart_policy(request_id, project_id, launch_inputs, credentials, false)
            .await
    }
    pub async fn ensure_with_restart_policy(
        &self,
        request_id: &str,
        project_id: &str,
        launch_inputs: Option<LaunchInputs>,
        credentials: BTreeMap<String, String>,
        no_auto_restart: bool,
    ) -> Result<OpenResult> {
        let mut params = json!({"requestId":request_id,"expectedGeneration":self.identity.generation,"projectId":project_id,"credentials":credentials,"noAutoRestart":no_auto_restart});
        if let Some(inputs) = launch_inputs {
            params["launchInputs"] = serde_json::to_value(inputs)?;
        }
        self.call("project.ensure", params).await.with_context(||format!("project.ensure requestId {request_id}; use host.operation to reconcile a lost response"))
    }
    pub async fn open(&self, input: ResolveProject) -> Result<OpenResult> {
        self.open_with_request(&uuid::Uuid::new_v4().to_string(), input)
            .await
    }
    pub async fn open_with_request(
        &self,
        request_id: &str,
        mut input: ResolveProject,
    ) -> Result<OpenResult> {
        let projects = self.list().await?;
        if let Some(existing) = select_project(&projects, &input)? {
            input.registration = existing.clone();
        } else {
            if let Some(id) = &input.requested_project_id {
                input.registration.project_id = id.clone();
            }
            match self
                .register(
                    &uuid::Uuid::new_v4().to_string(),
                    input.registration.clone(),
                )
                .await
            {
                Ok(registration) => input.registration = registration,
                Err(original) => {
                    if original
                        .downcast_ref::<RemoteError>()
                        .is_none_or(|error| error.code != "dataDirConflict")
                    {
                        return Err(original);
                    }
                    let current = self.list().await?;
                    let existing = select_project(&current, &input)?;
                    if let Some(existing) = existing {
                        input.registration = existing.clone();
                    } else {
                        return Err(original);
                    }
                }
            }
        }
        input.launch_inputs.options.data_dir = Some(input.registration.data_dir.clone());
        self.ensure_with_restart_policy(
            request_id,
            &input.registration.project_id,
            Some(input.launch_inputs),
            input.credentials,
            input.no_auto_restart,
        )
        .await
    }
    pub async fn restart(
        &self,
        mut input: ResolveProject,
        strategy: StopStrategy,
    ) -> Result<OpenResult> {
        let projects = self.list().await?;
        let Some(registration) = select_project(&projects, &input)?.cloned() else {
            return self.open(input).await;
        };
        input.registration = registration.clone();
        input.requested_project_id = Some(registration.project_id.clone());
        input.launch_inputs.options.data_dir = Some(registration.data_dir.clone());
        let status = self
            .status()
            .await?
            .projects
            .into_iter()
            .find(|project| project.registration.project_id == registration.project_id)
            .context("projectNotFound")?;
        if status.state == "stopped" {
            return self.open(input).await;
        }
        ensure!(
            matches!(status.state.as_str(), "ready" | "legacyPending"),
            "project is {}; reconcile its existing lifecycle operation before restarting",
            status.state
        );
        let generation = status
            .service
            .as_ref()
            .map(|service| service.identity.generation.as_str())
            .or_else(|| {
                status
                    .migration
                    .as_ref()
                    .and_then(|migration| migration["generation"].as_str())
            })
            .context("service generation unavailable")?;
        let request_id = uuid::Uuid::new_v4().to_string();
        let receipt = self
            .stop_project(&request_id, &registration.project_id, generation, strategy)
            .await?;
        ensure!(
            receipt["state"] == "completed",
            "restart stop is {}{}; reconcile host.operation requestId {} before activation",
            receipt["state"],
            receipt["message"]
                .as_str()
                .map(|message| format!(" ({message})"))
                .unwrap_or_default(),
            request_id
        );
        self.open(input).await
    }
    pub async fn reconnect(&self, project_id: &str) -> Result<OpenResult> {
        let project = self
            .status()
            .await?
            .projects
            .into_iter()
            .find(|p| p.registration.project_id == project_id)
            .context("projectNotFound")?;
        let service = project.service.clone();
        ensure!(
            project.state == "ready" && service.is_some(),
            "project is {}; explicit activation required",
            project.state
        );
        Ok(OpenResult { project, service })
    }
    pub async fn stop_project(
        &self,
        request_id: &str,
        project_id: &str,
        service_generation: &str,
        strategy: StopStrategy,
    ) -> Result<Value> {
        self.stop_project_with_scheduling(
            request_id,
            project_id,
            service_generation,
            strategy,
            true,
        )
        .await
    }
    pub async fn stop_project_with_scheduling(
        &self,
        request_id: &str,
        project_id: &str,
        service_generation: &str,
        strategy: StopStrategy,
        suppress_scheduling: bool,
    ) -> Result<Value> {
        let mut params = json!({"requestId":request_id,"expectedGeneration":self.identity.generation,"projectId":project_id,"serviceGeneration":service_generation,"strategy":strategy});
        if !suppress_scheduling {
            params["suppressScheduling"] = json!(false);
        }
        self.call("project.stop",params).await.with_context(||format!("project.stop requestId {request_id}; use host.operation to reconcile a lost response"))
    }
    pub async fn stop(
        &self,
        request_id: &str,
        expected_generation: &str,
        strategy: StopStrategy,
    ) -> Result<Value> {
        self.call("host.stop",json!({"requestId":request_id,"expectedGeneration":expected_generation,"strategy":strategy})).await.with_context(||format!("host.stop requestId {request_id}; use host.operation to reconcile a lost response"))
    }
    pub async fn operation(&self, request_id: &str) -> Result<Option<Value>> {
        let result: Value = self
            .call("host.operation", json!({"requestId":request_id}))
            .await?;
        Ok((!result["operation"].is_null()).then(|| result["operation"].clone()))
    }
    pub fn operation_offline(&self, request_id: &str) -> Result<Option<Value>> {
        crate::operation_offline(&self.home, request_id)
    }
    pub async fn swarm(&self, method: &str, params: Value) -> Result<Subscription> {
        ensure!(method.starts_with("swarm."), "expected Swarm method");
        let (mut connection, hello) = self.hello(&["swarmV1"]).await?;
        ensure!(
            hello["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|v| v == "swarmV1")),
            "Swarm unavailable. Start an isolated Host with AREAL_SWARM_V1=1."
        );
        let id = uuid::Uuid::new_v4().to_string();
        wire::write(
            connection.get_mut(),
            &json!({"version":VERSION,"id":id,"method":method,"params":params}),
        )
        .await?;
        let initial = response_result(
            wire::read(&mut connection)
                .await?
                .context("Host disconnected during Swarm request")?,
            &id,
        )?;
        Ok(Subscription {
            connection,
            initial,
        })
    }
    pub async fn subscribe(&self) -> Result<Subscription> {
        let mut connection = self.connection().await?;
        wire::write(
            connection.get_mut(),
            &json!({"version":VERSION,"id":"subscribe","method":"host.subscribe","params":{}}),
        )
        .await?;
        let initial = response_result(
            wire::read(&mut connection)
                .await?
                .context("subscription closed")?,
            "subscribe",
        )?;
        Ok(Subscription {
            connection,
            initial,
        })
    }
    pub fn home(&self) -> &Path {
        &self.home
    }
}

fn version_notice(host: &str, client: &str) -> Option<String> {
    match crate::server::updates::compare_versions(host, client).ok()? {
        std::cmp::Ordering::Less => Some(format!(
            "Host {host} is older than CLI/TUI {client}; upgrade restart pending. Active tasks are preserved. When idle, run areal-harness host stop, then reopen with the newer CLI or desktop application."
        )),
        std::cmp::Ordering::Greater => Some(format!(
            "Connected to newer Host {host} with CLI/TUI {client}; the newer Host is retained without downgrade. Upgrade your CLI/TUI."
        )),
        std::cmp::Ordering::Equal => None,
    }
}
pub struct Subscription {
    connection: BufReader<UnixStream>,
    pub initial: Value,
}
impl Subscription {
    pub async fn next(&mut self) -> Result<Option<Value>> {
        wire::read(&mut self.connection).await
    }
}
#[derive(Debug)]
pub(crate) struct RemoteError {
    pub(crate) code: String,
    message: String,
}
impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for RemoteError {}
fn response_result(response: Value, id: &str) -> Result<Value> {
    ensure!(
        response["version"] == VERSION && response["id"] == id,
        "invalid Host response envelope"
    );
    if let Some(error) = response.get("error") {
        return Err(RemoteError {
            code: error["code"].as_str().unwrap_or("internalError").into(),
            message: error["message"]
                .as_str()
                .unwrap_or("Host request failed")
                .into(),
        }
        .into());
    }
    response
        .get("result")
        .cloned()
        .context("missing Host response result")
}

/// `-p`/exec 会话各自登记 `<home>/cli/runs/<id>/state`，只属于那次会话；
/// 没指定数据目录的启动不能接管它，否则同一目录跑过两次会话后就报歧义。
fn session_private(project: &ProjectRegistration) -> bool {
    let mut parts = project.data_dir.components().rev();
    parts.next().is_some_and(|part| part.as_os_str() == "state")
        && parts.next().is_some()
        && parts.next().is_some_and(|part| part.as_os_str() == "runs")
        && parts.next().is_some_and(|part| part.as_os_str() == "cli")
}

fn host_spawn_environment(
    home: &Path,
    vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    const PASSTHROUGH_KEYS: &[&str] = &[
        "HOME",
        "PATH",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "TERM",
        "SHELL",
        "USER",
        "LOGNAME",
        "SSH_AUTH_SOCK",
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
        "AREAL_CORE_USER_HOME",
        "AREAL_CORE_CONFIG_HOME",
        "AREAL_CORE_CONFIG",
        "AREAL_HARNESS_TOOL_EXTENSIONS",
        "AREAL_CORE_DESKTOP_CONFIG",
        "AREAL_CORE_SANDBOX_PROFILE",
        "AREAL_CORE_WORKGROUP_POLICY",
        "AREAL_CORE_WORKGROUP_TOOLCHAIN",
        "AREAL_HOST_WEBSOCKET",
        "AREAL_SWARM_V1",
        "AREAL_STAGED_RUNTIME_CACHE",
        "AREAL_STAGED_RUNTIME_CHANNEL",
        "AREAL_STAGED_RUNTIME_SHA256",
    ];
    let mut env = BTreeMap::new();
    for (name, value) in vars {
        if let Some(key) = name.to_str() {
            let passthrough = PASSTHROUGH_KEYS.contains(&key)
                || areal_config::PROXY_ENV_VARS.contains(&key)
                || areal_config::TLS_ENV_VARS.contains(&key)
                || areal_runtime_host_tools::is_toolchain_discovery_variable(key);
            let unrestricted_runtime =
                areal_runtime_host_tools::is_unrestricted_runtime_variable(key)
                    && value
                        .to_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 4096 && !s.contains('\0'));
            if passthrough || unrestricted_runtime {
                env.insert(name, value);
            }
        }
    }
    env.insert("AREAL_HARNESS_HOME".into(), home.as_os_str().to_owned());
    env.insert(
        "AREAL_HARNESS_SERVICE_HOME".into(),
        home.as_os_str().to_owned(),
    );
    env
}

fn select_project<'a>(
    projects: &'a [ProjectRegistration],
    input: &ResolveProject,
) -> Result<Option<&'a ProjectRegistration>> {
    if let Some(id) = &input.requested_project_id {
        let selected = projects.iter().find(|p| &p.project_id == id);
        if let Some(selected) = selected {
            ensure!(
                selected.workspace == input.registration.workspace
                    && (!input.explicit_data_dir
                        || selected.data_dir == input.registration.data_dir),
                "projectConflict: explicit project binding differs"
            );
        }
        return Ok(selected);
    }
    let candidates: Vec<_> = projects
        .iter()
        .filter(|p| {
            p.workspace == input.registration.workspace
                && (if input.explicit_data_dir {
                    p.data_dir == input.registration.data_dir
                } else {
                    !session_private(p)
                })
        })
        .collect();
    if candidates.len() < 2 {
        return Ok(candidates.first().copied());
    }
    let defaults: Vec<_> = candidates
        .iter()
        .copied()
        .filter(|p| p.default_binding)
        .collect();
    if defaults.len() == 1 {
        return Ok(defaults.first().copied());
    }
    anyhow::bail!(
        "projectAmbiguous: choose a projectId from {}",
        candidates
            .iter()
            .map(|p| p.project_id.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_version_notices_preserve_the_newer_host_and_active_work() {
        let versions = ["0.1.8", "0.1.18", "0.1.19-beta.1", "0.1.19"];
        for (i, host) in versions.iter().enumerate() {
            for (j, client) in versions.iter().enumerate() {
                match i.cmp(&j) {
                    std::cmp::Ordering::Less => {
                        let notice = version_notice(host, client).unwrap();
                        assert!(notice.contains("restart pending"));
                        assert!(notice.contains("Active tasks are preserved"));
                        assert!(notice.contains("When idle"));
                    }
                    std::cmp::Ordering::Greater => {
                        let notice = version_notice(host, client).unwrap();
                        assert!(notice.contains("without downgrade"));
                        assert!(notice.contains("Upgrade your CLI/TUI"));
                    }
                    std::cmp::Ordering::Equal => assert!(version_notice(host, client).is_none()),
                }
            }
        }
        assert!(version_notice("fixture", "0.1.19").is_none());
    }

    #[tokio::test]
    async fn client_connect_or_start_reuses_both_older_and_newer_hosts_without_stop() {
        use std::os::unix::fs::PermissionsExt;
        for version in ["0.1.18", "0.1.19-beta.1", "9.0.0"] {
            let root = tempfile::tempdir().unwrap();
            let home = storage::prepare_host_home(root.path()).unwrap();
            let host_dir = home.join("host");
            storage::private_dir(&host_dir).unwrap();
            let socket = storage::control_socket(&host_dir).unwrap();
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
            let identity = HostIdentity {
                version: VERSION,
                host_id: "fixture-host".into(),
                generation: "fixture-generation".into(),
                socket_path: socket,
                auth_file: host_dir.join("auth.json"),
                pid: std::process::id(),
                executable_version: version.into(),
                executable_digest: None,
            };
            let lock = storage::open_private(&home.join("host.lock"), true).unwrap();
            let binding =
                crate::auth_binding::Binding::new(&identity, &lock, "fixture-token").unwrap();
            storage::write(&host_dir.join("auth-binding.json"), &binding).unwrap();
            storage::write(&identity.auth_file, &"fixture-token").unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let request = wire::read(&mut stream).await.unwrap().unwrap();
                assert_eq!(request["method"], "hello");
                wire::write(stream.get_mut(), &json!({"version":VERSION,"id":"hello","result":{"hostId":"fixture-host","generation":"fixture-generation"}})).await.unwrap();
            });
            let client = Client::connect_or_start_at(home.clone()).await.unwrap();
            assert_eq!(client.identity().executable_version, version);
            assert_eq!(client.identity().generation, identity.generation);
            assert_eq!(
                storage::read::<crate::auth_binding::Binding>(&host_dir.join("auth-binding.json"))
                    .unwrap()
                    .identity
                    .executable_version,
                version
            );
            assert!(!home.join("host.log").exists());
            server.await.unwrap();
        }
    }
    fn input() -> ResolveProject {
        let registration = ProjectRegistration {
            project_id: "new".into(),
            workspace: "/workspace".into(),
            data_dir: "/default-state".into(),
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        ResolveProject {
            explicit_data_dir: false,
            no_auto_restart: false,
            requested_project_id: None,
            launch_inputs: LaunchInputs {
                workspace: registration.workspace.clone(),
                cwd: "/workspace".into(),
                config_home: "/configuration".into(),
                homedir: None,
                config_path: None,
                deployment_path: None,
                schedule_preparation: None,
                environment: BTreeMap::new(),
                credential_names: Vec::new(),
                options: areal_local_service::LocalArgs::default(),
            },
            registration,
            credentials: BTreeMap::new(),
            tool_extensions_file: None,
        }
    }
    #[test]
    fn project_selection_requires_unique_binding_or_explicit_identity() {
        let mut input = input();
        let mut first = input.registration.clone();
        first.project_id = "one".into();
        first.data_dir = "/first".into();
        let mut second = first.clone();
        second.project_id = "two".into();
        second.data_dir = "/second".into();
        assert_eq!(
            select_project(&[first.clone()], &input)
                .unwrap()
                .unwrap()
                .project_id,
            "one"
        );
        assert!(
            select_project(&[first.clone(), second.clone()], &input)
                .unwrap_err()
                .to_string()
                .contains("projectAmbiguous")
        );
        let mut session = first.clone();
        session.project_id = "session".into();
        session.data_dir = "/home/cli/runs/run-one/state".into();
        let mut other = session.clone();
        other.data_dir = "/home/cli/runs/run-two/state".into();
        assert!(
            select_project(&[session.clone(), other.clone()], &input)
                .unwrap()
                .is_none(),
            "会话私有登记不参与默认启动的选择"
        );
        assert_eq!(
            select_project(&[session, other, first.clone()], &input)
                .unwrap()
                .unwrap()
                .project_id,
            "one"
        );
        second.default_binding = true;
        assert_eq!(
            select_project(&[first.clone(), second.clone()], &input)
                .unwrap()
                .unwrap()
                .project_id,
            "two"
        );
        input.explicit_data_dir = true;
        input.registration.data_dir = first.data_dir.clone();
        assert_eq!(
            select_project(&[first.clone(), second.clone()], &input)
                .unwrap()
                .unwrap()
                .project_id,
            "one"
        );
        input.requested_project_id = Some("two".into());
        assert!(select_project(&[first.clone(), second.clone()], &input).is_err());
        input.explicit_data_dir = false;
        assert_eq!(
            select_project(&[first, second], &input)
                .unwrap()
                .unwrap()
                .project_id,
            "two"
        );
    }

    #[test]
    fn host_spawn_environment_forwards_ssh_shell_and_runtime_vars_while_excluding_secrets() {
        let oversized = "x".repeat(4097);
        let vars = [
            ("HOME", "/home/dev"),
            ("PATH", "/usr/local/bin:/usr/bin:/bin"),
            ("LC_ALL", "en_US.UTF-8"),
            ("TERM", "xterm-256color"),
            ("SHELL", "/bin/sh"),
            ("USER", "dev"),
            ("LOGNAME", "dev"),
            ("SSH_AUTH_SOCK", "/tmp/fixture-ssh-agent.sock"),
            ("HTTP_PROXY", "http://127.0.0.1:7890"),
            ("CARGO_HOME", "/home/dev/.cargo"),
            ("PYTHONPATH", "/workspace/python"),
            ("CONDA_PREFIX", "/opt/conda/envs/agent"),
            ("VIRTUAL_ENV", ""),
            ("JAVA_HOME", oversized.as_str()),
            ("OPENAI_API_KEY", "sk-secret"),
            ("GITHUB_TOKEN", "ghp-secret"),
            ("AREAL_HARNESS_CONFIG", "/tmp/override.toml"),
            ("AREAL_HARNESS_HOME", "/tmp/caller-home"),
            ("AREAL_HARNESS_SERVICE_HOME", "/tmp/caller-service-home"),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()));

        let env = host_spawn_environment(Path::new("/home/dev/.areal"), vars);
        let get = |k: &str| env.get(std::ffi::OsStr::new(k)).and_then(|v| v.to_str());

        assert_eq!(get("AREAL_HARNESS_HOME"), Some("/home/dev/.areal"));
        assert_eq!(get("AREAL_HARNESS_SERVICE_HOME"), Some("/home/dev/.areal"));
        assert_eq!(get("SSH_AUTH_SOCK"), Some("/tmp/fixture-ssh-agent.sock"));
        assert_eq!(get("USER"), Some("dev"));
        assert_eq!(get("LOGNAME"), Some("dev"));
        assert_eq!(get("SHELL"), Some("/bin/sh"));
        assert_eq!(get("TERM"), Some("xterm-256color"));
        assert_eq!(get("LC_ALL"), Some("en_US.UTF-8"));
        assert_eq!(get("HTTP_PROXY"), Some("http://127.0.0.1:7890"));
        assert_eq!(get("CARGO_HOME"), Some("/home/dev/.cargo"));
        assert_eq!(get("PYTHONPATH"), Some("/workspace/python"));
        assert_eq!(get("CONDA_PREFIX"), Some("/opt/conda/envs/agent"));

        assert_eq!(get("VIRTUAL_ENV"), None);
        assert_eq!(get("JAVA_HOME"), None);
        assert_eq!(get("OPENAI_API_KEY"), None);
        assert_eq!(get("GITHUB_TOKEN"), None);
        assert_eq!(get("AREAL_HARNESS_CONFIG"), None);
    }
}
