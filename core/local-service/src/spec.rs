use crate::storage;
use anyhow::{Context, Result, ensure};
use areal_config::{ConfigInputs, ConfigOverrides, ConfigSource};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::BTreeMap, ffi::OsString, path::PathBuf};

pub const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 1_800_000;
pub const DEFAULT_RUNTIME_OUTPUT_BYTES: u64 = 512 * 1024 * 1024;

pub fn effective_runtime_output_bytes(command: u64, cumulative: Option<u64>) -> u64 {
    cumulative.unwrap_or_else(|| command.max(DEFAULT_RUNTIME_OUTPUT_BYTES))
}

/// 所有本地入口共用启动参数；客户端外观不属于服务配置。
#[derive(Clone, Default, clap::Args, Serialize, Deserialize)]
#[group(multiple = true)]
#[serde(deny_unknown_fields)]
pub struct LocalArgs {
    #[arg(long)]
    pub permissions: Option<String>,
    #[arg(long, value_parser = ["native", "outer-container-perf", "full-access"])]
    pub sandbox_profile: Option<String>,
    #[arg(long)]
    pub scratch: Option<PathBuf>,
    #[arg(long)]
    pub config: Option<PathBuf>,
    #[arg(long)]
    pub workspace: Option<PathBuf>,
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    #[arg(long)]
    pub allow_write: bool,
    #[arg(long)]
    pub workgroup_policy: Option<PathBuf>,
    #[arg(long, requires = "workgroup_policy")]
    pub workgroup_toolchain: Option<PathBuf>,
    #[arg(long)]
    pub allow_network: bool,
    #[arg(long)]
    pub allow_concurrent_writes: bool,
    #[arg(long)]
    pub command_timeout_ms: Option<u64>,
    /// 交互终端单独预算，不放宽普通工具的命令期限。
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=86_400_000))]
    pub desktop_process_timeout_ms: Option<u64>,
    #[arg(long)]
    pub command_output_bytes: Option<u64>,
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    pub runtime_max_processes: Option<u32>,
    #[arg(long, value_parser = clap::value_parser!(u32).range(4..))]
    pub runtime_max_scopes: Option<u32>,
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    pub runtime_max_operations: Option<u32>,
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=17_179_869_184))]
    pub runtime_output_bytes: Option<u64>,
    #[arg(long)]
    pub model_endpoint: Option<String>,
    #[arg(long)]
    pub model_protocol: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub model_provider: Option<String>,
    #[arg(long)]
    pub api_key_env: Option<String>,
    #[arg(long)]
    pub desktop_config: Option<PathBuf>,
    #[arg(long)]
    #[serde(default)]
    pub read_only_path: Vec<PathBuf>,
    #[arg(long)]
    #[serde(default)]
    pub task_credential_command: Vec<PathBuf>,
    #[arg(long)]
    #[serde(default)]
    pub no_deployment_mcp: bool,
    /// 仅装配历史读取；执行部署修复后通过既有生命周期重新启动。
    #[arg(long, hide = true)]
    #[serde(default)]
    pub history_only: bool,
}

impl LocalArgs {
    pub fn launcher_args(&self) -> Vec<OsString> {
        let mut out = Vec::new();
        for (name, value) in [
            ("scratch", &self.scratch),
            ("config", &self.config),
            ("workspace", &self.workspace),
            ("data-dir", &self.data_dir),
            ("workgroup-policy", &self.workgroup_policy),
            ("workgroup-toolchain", &self.workgroup_toolchain),
            ("desktop-config", &self.desktop_config),
        ] {
            if let Some(value) = value {
                out.extend([format!("--{name}").into(), value.as_os_str().to_owned()]);
            }
        }
        for (name, paths) in [
            ("read-only-path", &self.read_only_path),
            ("task-credential-command", &self.task_credential_command),
        ] {
            for path in paths {
                out.extend([format!("--{name}").into(), path.as_os_str().to_owned()]);
            }
        }
        for (name, value) in [
            ("permissions", &self.permissions),
            ("sandbox-profile", &self.sandbox_profile),
            ("model-endpoint", &self.model_endpoint),
            ("model-protocol", &self.model_protocol),
            ("model", &self.model),
            ("model-provider", &self.model_provider),
            ("api-key-env", &self.api_key_env),
        ] {
            if let Some(value) = value {
                out.push(format!("--{name}={value}").into());
            }
        }
        for (name, enabled) in [
            ("no-deployment-mcp", self.no_deployment_mcp),
            ("history-only", self.history_only),
            ("allow-write", self.allow_write),
            ("allow-network", self.allow_network),
            ("allow-concurrent-writes", self.allow_concurrent_writes),
        ] {
            if enabled {
                out.push(format!("--{name}").into());
            }
        }
        for (name, value) in [
            ("command-timeout-ms", self.command_timeout_ms),
            (
                "desktop-process-timeout-ms",
                self.desktop_process_timeout_ms,
            ),
            ("command-output-bytes", self.command_output_bytes),
            ("runtime-output-bytes", self.runtime_output_bytes),
            ("runtime-max-scopes", self.runtime_max_scopes.map(u64::from)),
            (
                "runtime-max-operations",
                self.runtime_max_operations.map(u64::from),
            ),
            (
                "runtime-max-processes",
                self.runtime_max_processes.map(u64::from),
            ),
        ] {
            if let Some(value) = value {
                out.push(format!("--{name}={value}").into());
            }
        }
        out
    }
}

pub fn parse_agent_profile(value: &str) -> Result<areal_protocol::desktop::VersionRef> {
    let (id, revision) = value
        .rsplit_once('@')
        .context("--agent must use id@revision")?;
    ensure!(
        !id.is_empty() && !revision.is_empty(),
        "--agent must use id@revision"
    );
    ensure!(
        id.len() <= 128 && revision.len() <= 128,
        "--agent reference is too long"
    );
    ensure!(
        id.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':'))
            && revision
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':')),
        "--agent reference contains invalid characters"
    );
    Ok(areal_protocol::desktop::VersionRef {
        id: id.into(),
        revision: revision.into(),
    })
}

#[derive(Clone)]
pub struct LaunchContext {
    pub cwd: PathBuf,
    pub homedir: Option<PathBuf>,
    pub home: PathBuf,
    pub environment: BTreeMap<OsString, OsString>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaunchSpec {
    #[serde(skip)]
    pub ephemeral: bool,
    #[serde(skip)]
    pub context: Option<LaunchContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_grant: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_origin: Option<areal_protocol::service::Identity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<areal_protocol::service::Owner>,
    pub args: LocalArgs,
    pub home: PathBuf,
    pub bin_dir: PathBuf,
    pub launch_cwd: PathBuf,
    pub service_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub model_catalog_managed: bool,
    pub components: BTreeMap<String, String>,
}

impl LaunchSpec {
    pub fn resolve(args: &LocalArgs) -> Result<Self> {
        Self::in_bin(
            args,
            std::env::current_exe()?
                .canonicalize()?
                .parent()
                .context("binary directory")?
                .to_path_buf(),
        )
    }

    pub fn in_bin(args: &LocalArgs, bin_dir: PathBuf) -> Result<Self> {
        let home = crate::home()?;
        let mut environment: BTreeMap<_, _> = std::env::vars_os().collect();
        environment.insert(
            "AREAL_HARNESS_SERVICE_HOME".into(),
            home.clone().into_os_string(),
        );
        Self::in_context(
            args,
            bin_dir,
            &LaunchContext {
                cwd: std::env::current_dir()?,
                homedir: std::env::home_dir(),
                home,
                environment,
            },
        )
    }

    pub fn in_context(args: &LocalArgs, bin_dir: PathBuf, context: &LaunchContext) -> Result<Self> {
        ensure!(
            args.desktop_process_timeout_ms
                .is_none_or(|value| (1..=86_400_000).contains(&value)),
            "desktop process timeout must be 1..86400000 ms"
        );
        ensure!(
            args.runtime_max_processes.is_none_or(|value| value > 0),
            "runtime max processes must be positive"
        );
        ensure!(
            args.runtime_max_operations.is_none_or(|value| value > 0),
            "runtime max operations must be positive"
        );
        ensure!(
            args.runtime_max_scopes.is_none_or(|value| value >= 4),
            "runtime max scopes must be at least four"
        );
        ensure!(
            args.runtime_output_bytes.is_none_or(|value| value
                >= args.command_output_bytes.unwrap_or(8 * 1024 * 1024)
                && value <= 16 * 1024 * 1024 * 1024),
            "runtime output budget must cover one command and be at most 16 GiB"
        );
        ensure!(
            args.sandbox_profile
                .as_deref()
                .is_none_or(|profile| matches!(
                    profile,
                    "native" | "outer-container-perf" | "full-access"
                )),
            "sandbox profile must be native, outer-container-perf, or full-access"
        );
        let launch_cwd = context.cwd.canonicalize()?;
        let workspace = args
            .workspace
            .as_ref()
            .unwrap_or(&launch_cwd)
            .canonicalize()?;
        ensure!(workspace.is_dir(), "workspace must be a directory");
        let inputs = ConfigInputs {
            cwd: launch_cwd.clone(),
            homedir: context.homedir.clone(),
            env: context.environment.clone(),
            config_file: args.config.clone(),
            overrides: ConfigOverrides {
                permissions: args.permissions.clone(),
                listen: Some("127.0.0.1:0".into()),
                data_dir: args.data_dir.clone(),
                model: args.model.clone(),
                model_provider: args.model_provider.clone(),
                model_endpoint: args.model_endpoint.clone(),
                model_protocol: args.model_protocol.clone(),
                api_key_env: args.api_key_env.clone(),
                ..Default::default()
            },
        };
        // 共享服务与 launcher 的管理模式一致；缺少模型凭据不能阻止连接和设置恢复。
        let (config, execution_error) = if args.history_only {
            (areal_config::load_read_config(&inputs)?, None)
        } else {
            areal_config::load_service_config(&inputs)?
        };
        let root = context.home.clone();
        let workspace_key = storage::digest(workspace.as_os_str().as_encoded_bytes());
        let mapping = root
            .join("workspaces")
            .join(format!("{workspace_key}.json"));
        let data = if matches!(
            config.sources.get("server.data_dir"),
            Some(ConfigSource::Default)
        ) {
            if mapping.exists() {
                storage::read::<PathBuf>(&mapping)?
            } else {
                let legacy = root.join("state");
                if legacy.is_dir()
                    && std::fs::read_dir(&legacy)?
                        .filter_map(Result::ok)
                        .any(|entry| entry.path().extension().is_some_and(|e| e == "json"))
                {
                    eprintln!(
                        "Existing history remains at {}. Use --data-dir to open it, or areal-harness service bind to select it for this workspace.",
                        legacy.display()
                    );
                }
                root.join("instances")
                    .join(&workspace_key[..24])
                    .join("state")
            }
        } else {
            config.data_dir.clone()
        };
        let data = storage::canonical_pending(&data)?;
        ensure!(
            !data.starts_with(&workspace) && !root.starts_with(&workspace),
            "service state and registry must be outside the workspace"
        );
        let bin_dir = bin_dir.canonicalize()?;
        let mut binaries = BTreeMap::new();
        for name in ["areal", "areal-runtime", "areal-runtime-fs"]
            .into_iter()
            .chain(cfg!(target_os = "linux").then_some("areal-runtime-reaper"))
        {
            let directory = if name == "areal" {
                bin_dir.clone()
            } else {
                crate::runtime_bin_dir(&bin_dir)
            };
            let path = directory
                .join(name)
                .canonicalize()
                .with_context(|| format!("missing {name}; run make build"))?;
            // 比较文件内容，避免原路径被重新构建后静默复用旧服务。
            binaries.insert(name, storage::file_digest(&path)?);
        }
        let mut resolved = args.clone();
        resolved.workspace = Some(workspace.clone());
        resolved.data_dir = Some(data.clone());
        resolved.config = config.config_file.clone();
        resolved.history_only |= execution_error.is_some();
        if resolved.history_only {
            resolved.desktop_config = None;
            resolved.workgroup_policy = None;
            resolved.workgroup_toolchain = None;
            resolved.task_credential_command.clear();
            resolved.read_only_path.clear();
        }
        for path in [
            &mut resolved.scratch,
            &mut resolved.workgroup_policy,
            &mut resolved.workgroup_toolchain,
            &mut resolved.desktop_config,
        ]
        .into_iter()
        .flatten()
        {
            match path.canonicalize() {
                Ok(canonical) => *path = canonical,
                Err(_) if args.data_dir.is_some() && !args.history_only => {
                    let mut read_args = args.clone();
                    read_args.history_only = true;
                    return Self::in_context(&read_args, bin_dir.clone(), context);
                }
                Err(cause) => {
                    return Err(cause)
                        .with_context(|| format!("resolve launch path {}", path.display()));
                }
            }
        }
        for path in resolved
            .read_only_path
            .iter_mut()
            .chain(resolved.task_credential_command.iter_mut())
        {
            *path = path
                .canonicalize()
                .with_context(|| format!("resolve launch path {}", path.display()))?;
        }
        let mut effective = config.diagnostic(false);
        effective["server"]["data_dir"] = json!(data);
        // 默认模型单独按版本比较；热更新不改变部署身份。
        effective.as_object_mut().unwrap().remove("model");
        let mut files = BTreeMap::new();
        for (key, path) in [
            ("extensions", config.tool_extensions_file.as_ref()),
            ("deployment", resolved.desktop_config.as_ref()),
            ("workgroup", resolved.workgroup_policy.as_ref()),
        ] {
            if let Some(path) = path {
                match storage::file_digest(path) {
                    Ok(digest) => {
                        files.insert(key, (path, digest));
                    }
                    Err(_) if args.data_dir.is_some() && !args.history_only => {
                        let mut read_args = args.clone();
                        read_args.history_only = true;
                        return Self::in_context(&read_args, bin_dir.clone(), context);
                    }
                    Err(cause) => return Err(cause),
                }
            }
        }
        let mut components = BTreeMap::new();
        let model_environment: BTreeMap<_, _> = config
            .sources
            .iter()
            .filter_map(|(field, source)| {
                if field.starts_with("model.")
                    && let ConfigSource::Env { name } = source
                {
                    Some((
                        name,
                        inputs
                            .env
                            .get(std::ffi::OsStr::new(name))
                            .map(|v| v.to_string_lossy()),
                    ))
                } else {
                    None
                }
            })
            .collect();
        for (key, value) in [
            (
                "model-inputs",
                json!({"environment":model_environment,"cli":[args.model.clone(),args.model_provider.clone(),args.model_endpoint.clone(),args.model_protocol.clone(),args.api_key_env.clone()]}),
            ),
            ("workspace", json!(workspace)),
            ("configuration", effective),
            (
                "permissions",
                json!({"policy":config.permissions,"scratch":resolved.scratch,
                    "readOnlyPaths":resolved.read_only_path,"taskCredentialCommands":resolved.task_credential_command,"noDeploymentMcp":resolved.no_deployment_mcp,"historyOnly":resolved.history_only,
                    "sandbox":args.sandbox_profile.as_deref().unwrap_or("full-access"),"allowConcurrentWrites":args.allow_concurrent_writes}),
            ),
            (
                "runtime",
                json!({"timeout":args.command_timeout_ms.unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS),
                "desktopTimeout":args.desktop_process_timeout_ms,
                "output":args.command_output_bytes.unwrap_or(8*1024*1024),
                "maxProcesses":args.runtime_max_processes.unwrap_or(16),
                "maxScopes":args.runtime_max_scopes.unwrap_or(256),
                "maxOperations":args.runtime_max_operations.unwrap_or(4096),
                "cumulativeOutput":effective_runtime_output_bytes(args.command_output_bytes.unwrap_or(8*1024*1024), args.runtime_output_bytes),"toolchain":resolved.workgroup_toolchain}),
            ),
            ("deployment", json!(files)),
            ("binaries", json!(binaries)),
        ] {
            components.insert(key.into(), storage::digest(&serde_json::to_vec(&value)?));
        }
        let fingerprint = storage::digest(&serde_json::to_vec(&components)?);
        components.insert("model".into(), config.model.fingerprint());
        let service_id = storage::digest(data.as_os_str().as_encoded_bytes())[..24].to_owned();
        storage::registry(&root, &service_id)?;
        let mut launch_context = context.clone();
        if resolved.history_only {
            // 降级可能来自部署或配置回退，移除命令后也必须同步撤掉凭据。
            for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
                launch_context
                    .environment
                    .remove(std::ffi::OsStr::new(name));
            }
        }
        Ok(Self {
            context: Some(launch_context),
            ephemeral: false,
            launch_grant: None,
            recovery_origin: None,
            owner: None,
            args: resolved,
            home: root,
            bin_dir,
            launch_cwd,
            service_id,
            fingerprint,
            model_catalog_managed: config.model_catalog_managed,
            components,
        })
    }

    pub fn directory(&self) -> Result<PathBuf> {
        storage::registry(&self.home, &self.service_id)
    }

    pub(crate) fn restart_command(&self) -> String {
        // PATH 中的安装版可能与当前开发版不同；保留参数以重启同一部署。
        std::iter::once(self.bin_dir.join("areal").into_os_string())
            .chain([OsString::from("service"), OsString::from("restart")])
            .chain(self.args.launcher_args())
            .map(|arg| shell_quote(&arg.to_string_lossy()))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

fn shell_quote(value: &str) -> String {
    if !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"/_-.=:".contains(&c))
    {
        value.into()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Cli {
        #[command(flatten)]
        local: LocalArgs,
    }

    #[test]
    fn restart_command_uses_current_binary_and_preserves_deployment_args() {
        let spec = LaunchSpec {
            context: None,
            ephemeral: false,
            launch_grant: None,
            recovery_origin: None,
            owner: None,
            args: LocalArgs {
                workspace: Some("/tmp/work space".into()),
                data_dir: Some("/tmp/state".into()),
                config: Some("/tmp/user's config.toml".into()),
                runtime_max_processes: Some(32),
                permissions: Some("ASK_PERMISSIONS".into()),
                ..Default::default()
            },
            bin_dir: "/repo/target/debug".into(),
            home: "/tmp/home".into(),
            launch_cwd: "/repo".into(),
            service_id: String::new(),
            fingerprint: String::new(),
            model_catalog_managed: false,
            components: BTreeMap::new(),
        };
        assert_eq!(
            spec.restart_command(),
            "/repo/target/debug/areal service restart --config '/tmp/user'\\''s config.toml' --workspace '/tmp/work space' --data-dir /tmp/state --permissions=ASK_PERMISSIONS --runtime-max-processes=32"
        );
        assert_eq!(
            shell_quote("$(touch /tmp/unwanted)"),
            "'$(touch /tmp/unwanted)'"
        );
    }

    #[test]
    fn process_capacity_is_optional_positive_and_forwarded() {
        let default = Cli::try_parse_from(["areal"]).unwrap();
        assert_eq!(default.local.runtime_max_processes, None);
        assert!(default.local.launcher_args().is_empty());
        let native = Cli::try_parse_from(["areal", "--sandbox-profile", "native"]).unwrap();
        assert_eq!(
            native.local.launcher_args(),
            [OsString::from("--sandbox-profile=native")]
        );
        for invalid in ["", "unknown"] {
            assert!(Cli::try_parse_from(["areal", "--sandbox-profile", invalid]).is_err());
        }
        let configured = Cli::try_parse_from(["areal", "--runtime-max-processes", "32"]).unwrap();
        assert_eq!(configured.local.runtime_max_processes, Some(32));
        assert_eq!(
            configured.local.launcher_args(),
            [OsString::from("--runtime-max-processes=32")]
        );
        for invalid in ["0", "-1", "4294967296"] {
            assert!(Cli::try_parse_from(["areal", "--runtime-max-processes", invalid]).is_err());
        }
    }

    #[test]
    fn history_only_drops_task_credentials_from_launch_context() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut context = LaunchContext {
            cwd: root.join("workspace"),
            home: root.join("service"),
            homedir: Some(root.clone()),
            environment: BTreeMap::from([("LANG".into(), "C".into())]),
        };
        std::fs::create_dir(&context.cwd).unwrap();
        for name in [
            "areal",
            "areal-runtime",
            "areal-runtime-fs",
            "areal-runtime-reaper",
        ] {
            std::fs::write(root.join(name), name).unwrap();
        }
        for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
            context.environment.insert(name.into(), "fixture".into());
        }
        let mut args = LocalArgs {
            data_dir: Some(root.join("data")),
            task_credential_command: vec![root.join("areal")],
            ..Default::default()
        };
        let active = LaunchSpec::in_context(&args, root.clone(), &context).unwrap();
        assert!(!active.args.history_only);
        assert_eq!(active.context.unwrap().environment, context.environment);

        let config = root.join("broken.toml");
        std::fs::write(&config, "[model").unwrap();
        args.config = Some(config);
        for history_only in [false, true] {
            args.history_only = history_only;
            let spec = LaunchSpec::in_context(&args, root.clone(), &context).unwrap();
            assert!(spec.args.history_only);
            assert!(spec.args.task_credential_command.is_empty());
            let env = spec.context.unwrap().environment;
            assert_eq!(env, BTreeMap::from([("LANG".into(), "C".into())]));
        }
    }

    #[test]
    fn persisted_default_uses_current_cumulative_output_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let context = LaunchContext {
            cwd: dir.path().join("workspace"),
            home: dir.path().join("service"),
            homedir: Some(dir.path().into()),
            environment: Default::default(),
        };
        std::fs::create_dir(&context.cwd).unwrap();
        for name in [
            "areal",
            "areal-runtime",
            "areal-runtime-fs",
            "areal-runtime-reaper",
        ] {
            std::fs::write(dir.path().join(name), name).unwrap();
        }
        let persisted = serde_json::to_value(LocalArgs::default()).unwrap();
        let args: LocalArgs = serde_json::from_value(persisted).unwrap();
        let spec =
            |args: &LocalArgs| LaunchSpec::in_context(args, dir.path().into(), &context).unwrap();
        let cold = spec(&args);
        assert_eq!(cold.args.runtime_output_bytes, None);
        let explicit = |limit| {
            spec(&LocalArgs {
                runtime_output_bytes: Some(limit),
                ..args.clone()
            })
        };
        assert_eq!(cold.fingerprint, explicit(512 << 20).fingerprint);
        assert_ne!(
            cold.components["runtime"],
            explicit(8 << 20).components["runtime"]
        );
        assert_eq!(effective_runtime_output_bytes(1024 << 20, None), 1024 << 20);
    }

    #[test]
    fn cumulative_output_and_operations_are_validated_and_forwarded() {
        let args = Cli::try_parse_from([
            "areal",
            "--runtime-output-bytes",
            "1073741824",
            "--runtime-max-operations",
            "65536",
        ])
        .unwrap()
        .local;
        assert!(
            args.launcher_args()
                .contains(&OsString::from("--runtime-output-bytes=1073741824"))
        );
        assert!(
            args.launcher_args()
                .contains(&OsString::from("--runtime-max-operations=65536"))
        );
        for (flag, value) in [
            ("--runtime-output-bytes", "0"),
            ("--runtime-output-bytes", "17179869185"),
            ("--runtime-max-operations", "0"),
            ("--runtime-max-operations", "4294967296"),
        ] {
            assert!(Cli::try_parse_from(["areal", flag, value]).is_err());
        }
        let smaller = LocalArgs {
            runtime_output_bytes: Some(1),
            ..Default::default()
        };
        assert!(
            LaunchSpec::in_bin(&smaller, PathBuf::new())
                .err()
                .unwrap()
                .to_string()
                .contains("runtime output budget must cover one command")
        );
    }

    #[test]
    fn scope_capacity_reserves_the_connection_command_and_turn_scopes() {
        let args = Cli::try_parse_from(["areal", "--runtime-max-scopes", "12"])
            .unwrap()
            .local;
        assert_eq!(args.runtime_max_scopes, Some(12));
        assert_eq!(
            args.launcher_args(),
            [OsString::from("--runtime-max-scopes=12")]
        );
        for value in ["0", "3", "4294967296"] {
            assert!(Cli::try_parse_from(["areal", "--runtime-max-scopes", value]).is_err());
        }
        let args = LocalArgs {
            runtime_max_scopes: Some(3),
            ..Default::default()
        };
        assert!(
            LaunchSpec::in_bin(&args, PathBuf::new())
                .err()
                .unwrap()
                .to_string()
                .contains("runtime max scopes")
        );
    }

    #[test]
    fn deserialized_zero_is_rejected_before_service_resolution() {
        let args = LocalArgs {
            runtime_max_processes: Some(0),
            ..Default::default()
        };
        let error = LaunchSpec::in_bin(&args, PathBuf::new()).err().unwrap();
        assert!(
            error
                .to_string()
                .contains("runtime max processes must be positive")
        );
    }
}
