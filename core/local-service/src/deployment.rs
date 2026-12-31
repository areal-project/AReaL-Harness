//! Shared foreground and in-process deployment grants. Only Runtime crosses exec.
use crate as areal_local_service;
use crate::LaunchSpec;
use anyhow::{Context, Result, ensure};
use clap::Parser;
use serde_json::json;
use std::{
    collections::BTreeMap,
    ffi::OsString,
    os::fd::AsRawFd,
    path::{Path, PathBuf},
};

#[derive(Parser)]
#[command(name = "areal serve")]
struct Args {
    #[arg(long)]
    workspace: Option<PathBuf>,
    #[arg(long)]
    scratch: Option<PathBuf>,
    #[arg(long)]
    read_only_path: Vec<PathBuf>,
    #[arg(long)]
    allow_write: bool,
    #[arg(long)]
    task_credential_command: Vec<PathBuf>,
    #[arg(long, default_value_t = 16, value_parser = clap::value_parser!(u32).range(1..))]
    runtime_max_processes: u32,
    #[arg(long, default_value_t = 256)]
    runtime_max_scopes: u32,
    #[arg(long, default_value_t = 4096, value_parser = clap::value_parser!(u32).range(1..))]
    runtime_max_operations: u32,
    #[arg(long)]
    workgroup_policy: Option<PathBuf>,
    #[arg(long)]
    workgroup_toolchain: Option<PathBuf>,
    #[arg(long)]
    allow_network: bool,
    #[arg(long)]
    allow_concurrent_writes: bool,
    #[arg(long, default_value_t = areal_local_service::DEFAULT_COMMAND_TIMEOUT_MS)]
    command_timeout_ms: u64,
    #[arg(long)]
    desktop_process_timeout_ms: Option<u64>,
    #[arg(long, default_value_t = 8 * 1024 * 1024)]
    command_output_bytes: u64,
    #[arg(long)]
    runtime_output_bytes: Option<u64>,
    #[arg(long, default_value = "full-access", value_parser = ["native", "outer-container-perf", "full-access"])]
    sandbox_profile: String,
    #[arg(long)]
    permissions: Option<String>,
    #[arg(long)]
    config: Option<PathBuf>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    listen: Option<String>,
    #[arg(long)]
    model_endpoint: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    model_provider: Option<String>,
    #[arg(long)]
    model_protocol: Option<String>,
    #[arg(long)]
    api_key_env: Option<String>,
    #[arg(long)]
    model_concurrency: Option<String>,
    #[arg(long)]
    max_threads: Option<String>,
    #[arg(long)]
    log_filter: Option<String>,
    #[arg(long)]
    max_active_turns: Option<String>,
    #[arg(long)]
    max_children_per_turn: Option<String>,
    #[arg(long)]
    max_agent_depth: Option<String>,
    #[arg(long)]
    management: bool,
    #[arg(long)]
    no_deployment_mcp: bool,
    #[arg(long)]
    history_only: bool,
    #[arg(long)]
    desktop: bool,
    #[arg(long)]
    ready_file: Option<PathBuf>,
    #[arg(long)]
    ready_metadata_file: Option<PathBuf>,
    #[arg(long)]
    auth_file: Option<PathBuf>,
    #[arg(long)]
    desktop_config: Option<PathBuf>,
}

impl Args {
    fn core_overrides(&self) -> Vec<OsString> {
        let mut out = Vec::new();
        for (name, value) in [
            ("permissions", self.permissions.as_ref().map(OsString::from)),
            (
                "config",
                self.config.as_ref().map(|p| p.as_os_str().to_owned()),
            ),
            (
                "data-dir",
                self.data_dir.as_ref().map(|p| p.as_os_str().to_owned()),
            ),
            ("listen", self.listen.as_ref().map(OsString::from)),
        ] {
            if let Some(value) = value {
                out.extend([format!("--{name}").into(), value]);
            }
        }
        for (name, value) in [
            ("model-endpoint", self.model_endpoint.as_deref()),
            ("model", self.model.as_deref()),
            ("model-provider", self.model_provider.as_deref()),
            ("model-protocol", self.model_protocol.as_deref()),
            ("api-key-env", self.api_key_env.as_deref()),
            ("model-concurrency", self.model_concurrency.as_deref()),
            ("max-threads", self.max_threads.as_deref()),
            ("log-filter", self.log_filter.as_deref()),
            ("max-active-turns", self.max_active_turns.as_deref()),
            (
                "max-children-per-turn",
                self.max_children_per_turn.as_deref(),
            ),
            ("max-agent-depth", self.max_agent_depth.as_deref()),
        ] {
            if let Some(value) = value {
                out.extend([format!("--{name}").into(), value.into()]);
            }
        }
        if self.management || self.desktop {
            out.push("--management".into());
        }
        if self.no_deployment_mcp {
            out.push("--no-deployment-mcp".into());
        }
        if self.history_only {
            out.push("--history-only".into());
        }
        out
    }

    fn runtime_args(&self, workspace: &Path, scratch: &Path, helper: &Path) -> Vec<OsString> {
        let mut out = vec![
            "--workspace".into(),
            workspace.as_os_str().to_owned(),
            "--scratch".into(),
            scratch.as_os_str().to_owned(),
            "--file-helper".into(),
            helper.as_os_str().to_owned(),
            "--wall-time-ms".into(),
            self.command_timeout_ms
                .max(self.desktop_process_timeout_ms.unwrap_or(0))
                .to_string()
                .into(),
            "--output-bytes".into(),
            self.command_output_bytes.to_string().into(),
            "--cumulative-output-bytes".into(),
            areal_local_service::effective_runtime_output_bytes(
                self.command_output_bytes,
                self.runtime_output_bytes,
            )
            .to_string()
            .into(),
            "--max-processes".into(),
            self.runtime_max_processes.to_string().into(),
            "--max-scopes".into(),
            self.runtime_max_scopes.to_string().into(),
            "--max-operations".into(),
            self.runtime_max_operations.to_string().into(),
            "--output-window-bytes".into(),
            self.command_output_bytes
                .min(8 * 1024 * 1024)
                .to_string()
                .into(),
            "--sandbox-profile".into(),
            self.sandbox_profile.clone().into(),
            "--signal-grace-ms".into(),
            RUNTIME_SIGNAL_GRACE_MS.into(),
        ];
        for path in &self.task_credential_command {
            out.extend([
                "--task-credential-command".into(),
                path.as_os_str().to_owned(),
            ]);
        }
        for path in &self.read_only_path {
            out.extend(["--read-only-path".into(), path.as_os_str().to_owned()]);
        }
        for (flag, enabled) in [
            ("--allow-network", self.allow_network),
            ("--allow-concurrent-writes", self.allow_concurrent_writes),
            ("--allow-write", self.allow_write),
        ] {
            if enabled {
                out.push(flag.into());
            }
        }
        out
    }
}

const RUNTIME_SIGNAL_GRACE_MS: &str = "16000";
fn runtime_env(
    command: &mut tokio::process::Command,
    credentials: bool,
    network: bool,
    full_access: bool,
    environment: Option<&BTreeMap<OsString, OsString>>,
) {
    let get = |name: &str| match environment {
        Some(values) => values.get(std::ffi::OsStr::new(name)).cloned(),
        None => std::env::var_os(name),
    };
    command.env_clear();
    command.envs(areal_runtime_host_tools::deployment_environment_from(get));
    if network {
        command.envs(areal_runtime_host_tools::network_environment_from(get));
    }
    for name in ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM"] {
        if let Some(value) = get(name) {
            command.env(name, value);
        }
    }
    // Supervisor consumes these as deny roots, never as extension environment.
    for name in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_CORE_HOME",
    ] {
        if let Some(value) = get(name).filter(|v| !v.is_empty()) {
            command.env(name, value);
        }
    }
    // SSH agent 是宿主认证能力；只交给完整授权部署，Runtime 再按有效 Scope 收窄。
    // 不透传 token、私钥或 askpass 程序，也不把该能力放入普通工具链发现环境。
    if full_access {
        command.envs(areal_runtime_host_tools::unrestricted_runtime_environment_from(get));
        if let Some(socket) = get("SSH_AUTH_SOCK") {
            command.env("SSH_AUTH_SOCK", socket);
        }
    }
    if credentials {
        for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
            if let Some(value) = get(name) {
                command.env(name, value);
            }
        }
    }
}

pub async fn serve(args: Vec<OsString>) -> Result<()> {
    let args = Args::parse_from(std::iter::once(OsString::from("areal serve")).chain(args));
    let directory = std::env::current_exe()?.canonicalize()?;
    let server = args.prepare(directory.parent().unwrap(), None, None)?;
    areal_server::run(server).await
}

pub(crate) fn project(spec: &LaunchSpec, lease: &std::fs::File) -> Result<areal_server::Args> {
    let mut args = Args::try_parse_from(
        std::iter::once(OsString::from("project")).chain(spec.args.launcher_args()),
    )?;
    args.desktop = true;
    args.prepare(
        &spec.bin_dir,
        Some(lease),
        spec.context.as_ref().map(|c| &c.environment),
    )
}
impl Args {
    fn prepare(
        mut self,
        bin_dir: &Path,
        lease: Option<&std::fs::File>,
        environment: Option<&BTreeMap<OsString, OsString>>,
    ) -> Result<areal_server::Args> {
        let workspace = self
            .workspace
            .as_ref()
            .context("--workspace is required")?
            .canonicalize()?;
        ensure!(workspace.is_dir(), "workspace must be a directory");
        let full = self.sandbox_profile == "full-access";
        self.allow_write |= full;
        self.allow_network |= full;
        ensure!(
            self.workgroup_policy.is_none() || self.allow_write,
            "workgroup requires a writable deployment"
        );
        ensure!(
            (1..=86400000).contains(&self.command_timeout_ms)
                && (1..=67108864).contains(&self.command_output_bytes),
            "invalid command limits"
        );
        ensure!(
            self.desktop_process_timeout_ms
                .is_none_or(|v| (1..=86400000).contains(&v)),
            "invalid desktop process timeout"
        );
        if self.desktop && self.listen.is_none() {
            self.listen = Some("127.0.0.1:0".into());
        }
        ensure!(
            self.desktop_process_timeout_ms.is_none() || self.desktop,
            "desktop process timeout requires --desktop"
        );
        ensure!(
            [&self.ready_file, &self.ready_metadata_file]
                .into_iter()
                .flatten()
                .all(|p| !p.exists()),
            "ready output already exists"
        );
        let mut server = areal_server::Args::try_parse_from(
            std::iter::once(OsString::from("project")).chain(self.core_overrides()),
        )?;
        let runtime = crate::runtime_bin_dir(bin_dir);
        let binary = runtime.join("areal-runtime");
        let helper = runtime.join("areal-runtime-fs");
        let scratch = if let Some(path) = &self.scratch {
            path.canonicalize()?
        } else {
            let path = match self.data_dir.as_ref().and_then(|p| p.parent()) {
                Some(parent) => parent.join("scratch"),
                None => crate::raw_home()?.join("scratch"),
            };
            std::fs::create_dir_all(&path)?;
            path.canonicalize()?
        };
        ensure!(
            scratch.is_dir()
                && !scratch.starts_with(&workspace)
                && !workspace.starts_with(&scratch),
            "scratch must be disjoint from workspace"
        );
        if let Some(data) = &self.data_dir {
            std::fs::create_dir_all(data)?;
            let data = data.canonicalize()?;
            ensure!(
                !scratch.starts_with(&data) && !data.starts_with(&scratch),
                "scratch must be disjoint from Core data"
            );
        }
        if !full {
            for path in [&binary, &helper, &std::env::current_exe()?] {
                let path = path.canonicalize()?;
                ensure!(
                    !path.starts_with(&scratch)
                        && !(self.allow_write && path.starts_with(&workspace)),
                    "trusted binaries must be outside writable roots"
                );
            }
        }
        let mut command = areal_runtime_client::Client::deployment_command(&binary);
        command
            .args(self.runtime_args(&workspace, &scratch, &helper))
            .current_dir(&workspace);
        runtime_env(
            &mut command,
            !self.task_credential_command.is_empty(),
            self.allow_network,
            full,
            environment,
        );
        if let Some(lease) = lease {
            let lease = lease.try_clone()?;
            command
                .arg("--service-lease-fd")
                .arg(lease.as_raw_fd().to_string());
            // Only the Runtime process inherits this duplicate. Keep CLOEXEC on
            // every descriptor in Host, even during concurrent project starts.
            unsafe {
                command.pre_exec(move || {
                    if libc::fcntl(lease.as_raw_fd(), libc::F_SETFD, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        // Declare the deployment contract for thread permission selection while
        // dormant. Client checks isolation in the real handshake before any RPC.
        let sandbox = match self.sandbox_profile.as_str() {
            "full-access" => "fullAccess",
            "outer-container-perf" => "outerContainerPerfV1",
            _ if cfg!(target_os = "linux") => "runtimeBubblewrapPathV1",
            _ => "runtimeSeatbeltPathV1",
        };
        let capabilities = json!({
            "restrictedScopeIsolation":true,
            "filesystem":{
                "writeSerialization":if self.allow_concurrent_writes { "filePaths" } else { "conflictingPaths" },
                "symlinks":"reject","search":"scopedNativeV1","artifactDelivery":true
            },
            "methods":["fs.execute","scope.check","process.startQueued","process.write","process.resize","process.closeStdin"],
            "scopeSource":true,"runtimeImageViewsV1":true,"processReadPathPrecheck":true,
            "processLimits":{"wallTimeMs":self.command_timeout_ms.max(self.desktop_process_timeout_ms.unwrap_or(0)),"outputBytes":self.command_output_bytes,"maxProcesses":self.runtime_max_processes},
            "fullAccess":full,"rootNetwork":if self.allow_network{"inherit"}else{"deny"},
            "builtinTools":{"searchFiles":{"path":helper,"version":1}},
            "processInput":{"stdin":true,"tty":true,"resize":true,"closeStdin":true,"maxBytes":65536},
            "sandbox":sandbox,"readOnlyPaths":self.read_only_path
        });
        server.client = Some(areal_runtime_client::Client::deferred(
            command,
            capabilities,
        ));
        server.command_timeout_ms = self
            .desktop_process_timeout_ms
            .map(|_| self.command_timeout_ms);
        server.command_scratch = Some(scratch);
        server.workspace = Some(workspace);
        server.allow_write = self.allow_write;
        server.ready_file = self.ready_file;
        server.ready_metadata_file = self.ready_metadata_file;
        server.auth_file = self.auth_file;
        server.desktop_config = self.desktop_config;
        server.workgroup_policy = self.workgroup_policy;
        server.workgroup_toolchain = self.workgroup_toolchain;
        Ok(server)
    }
}
