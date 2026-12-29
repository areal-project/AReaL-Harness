use crate::{LaunchInputs, ProjectRegistration, ProjectSource};
use anyhow::{Context, Result, ensure};
use areal_local_service::{LaunchContext, LaunchSpec, LocalArgs, storage};
use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, path::Path};

pub(super) fn remote_profile(
    inputs: &LaunchInputs,
) -> Result<Option<areal_protocol::desktop::VersionRef>> {
    let Some(preparation) = &inputs.schedule_preparation else {
        return Ok(None);
    };
    let profile = match preparation {
        crate::SchedulePreparation::External { default_profile } => {
            return default_profile
                .clone()
                .map(serde_json::from_value)
                .transpose()
                .map_err(Into::into);
        }
        crate::SchedulePreparation::Managed { .. } => {
            let path = inputs
                .deployment_path
                .as_ref()
                .context("saved managed deployment missing")?;
            let deployment: serde_json::Value = storage::read(path)?;
            let profiles = deployment["profiles"]
                .as_array()
                .context("saved managed profiles missing")?;
            let derived: Vec<_> = profiles
                .iter()
                .filter(|profile| {
                    profile["allowPluginSkills"] == true
                        && profile["revision"].as_str().is_some_and(|revision| {
                            revision.strip_prefix("resources-").is_some_and(|suffix| {
                                suffix.len() == 32
                                    && suffix.bytes().all(|byte| {
                                        byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
                                    })
                            })
                        })
                })
                .collect();
            ensure!(
                derived.len() == 1,
                "saved managed resource profile is ambiguous or missing"
            );
            let selected = derived[0];
            ensure!(
                profiles.iter().any(|base| base["id"] == selected["id"]
                    && base["revision"].is_string()
                    && base["revision"] != selected["revision"]),
                "saved managed profile has no matching base"
            );
            serde_json::json!({"id":selected["id"],"revision":selected["revision"]})
        }
    };
    Ok(Some(serde_json::from_value(profile)?))
}

pub struct ResolveProject {
    pub explicit_data_dir: bool,
    pub no_auto_restart: bool,
    pub requested_project_id: Option<String>,
    pub registration: ProjectRegistration,
    pub launch_inputs: LaunchInputs,
    pub credentials: BTreeMap<String, String>,
    /// 解析后的工具扩展文件；CLI 用它把单次运行的 MCP 合并成临时扩展文件。
    pub tool_extensions_file: Option<std::path::PathBuf>,
}
impl ResolveProject {
    pub fn from_local_args(args: &LocalArgs) -> Result<Self> {
        Self::from_spec(args, LaunchSpec::resolve(args)?, false)
    }

    /// exec 只请求执行，不能把配置错误覆盖成只读服务的准入拒绝。
    pub fn from_exec_args(args: &LocalArgs) -> Result<Self> {
        Self::from_spec(args, LaunchSpec::resolve(args)?, true)
    }

    fn from_spec(args: &LocalArgs, spec: LaunchSpec, require_execution: bool) -> Result<Self> {
        let context = spec.context.as_ref().unwrap();
        let (config, execution_error) =
            areal_config::load_service_config(&areal_config::ConfigInputs {
                cwd: context.cwd.clone(),
                homedir: context.homedir.clone(),
                env: context.environment.clone(),
                config_file: spec.args.config.clone(),
                overrides: areal_config::ConfigOverrides {
                    data_dir: args.data_dir.clone(),
                    api_key_env: args.api_key_env.clone(),
                    model: args.model.clone(),
                    model_provider: args.model_provider.clone(),
                    model_endpoint: args.model_endpoint.clone(),
                    model_protocol: args.model_protocol.clone(),
                    ..Default::default()
                },
            })?;
        if require_execution {
            if let Some(cause) = execution_error.as_ref() {
                anyhow::bail!(
                    "Cannot execute. Fix the configuration and run areal config validate: {cause}"
                );
            }
            ensure!(
                !spec.args.history_only,
                "Execution deployment is unavailable. Check the desktop configuration and tool extensions."
            );
        }
        let mut credentials = BTreeMap::new();
        let mut names = Vec::new();
        let mut references: std::collections::BTreeSet<_> = config
            .model
            .api_key_env
            .iter()
            .chain(
                config
                    .model_catalog
                    .iter()
                    .filter_map(|provider| provider.api_key_env.as_ref()),
            )
            .map(String::as_str)
            .collect();
        if execution_error.is_none() && !spec.args.task_credential_command.is_empty() {
            // 任务凭据仅交给显式声明的程序，值沿内存凭据通道传递，不进入启动记录。
            let task_names = areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT;
            ensure!(
                !task_names.iter().any(|name| references.contains(name)),
                "task credentials cannot also be model credentials"
            );
            references.extend(task_names);
        }
        for name in references {
            if let Some(value) = context.environment.get(std::ffi::OsStr::new(name)) {
                names.push(name.to_owned());
                credentials.insert(
                    name.to_owned(),
                    value
                        .to_str()
                        .context("credential environment must be UTF-8")?
                        .to_owned(),
                );
            } else if config.model.api_key_env.as_deref() == Some(name) {
                names.push(name.to_owned());
            }
        }
        let environment = std::env::vars()
            .filter(|(name, _)| allowed_environment(name))
            .collect();
        let workspace = spec.args.workspace.clone().unwrap();
        Ok(Self {
            explicit_data_dir: args.data_dir.is_some()
                || !matches!(
                    config.sources.get("server.data_dir"),
                    Some(areal_config::ConfigSource::Default)
                ),
            requested_project_id: None,
            no_auto_restart: false,
            registration: ProjectRegistration {
                project_id: uuid::Uuid::new_v4().to_string(),
                workspace: workspace.clone(),
                data_dir: spec.args.data_dir.clone().unwrap(),
                source: ProjectSource::Cli,
                default_binding: false,
            },
            launch_inputs: LaunchInputs {
                workspace,
                cwd: context.cwd.clone(),
                config_home: config.home.clone(),
                homedir: context.homedir.clone(),
                config_path: spec.args.config.clone(),
                deployment_path: spec.args.desktop_config.clone(),
                schedule_preparation: None,
                environment,
                credential_names: names,
                options: spec.args,
            },
            credentials,
            tool_extensions_file: config.tool_extensions_file.clone(),
        })
    }
}
pub(crate) fn allowed_environment(name: &str) -> bool {
    areal_config::is_config_environment_name(name)
        || areal_config::PROXY_ENV_VARS.contains(&name)
        || areal_config::TLS_ENV_VARS.contains(&name)
        || areal_runtime_host_tools::is_toolchain_discovery_variable(name)
        || areal_runtime_host_tools::is_unrestricted_runtime_variable(name)
        || matches!(
            name,
            "SSH_AUTH_SOCK"
                | "PATH"
                | "LANG"
                | "LC_ALL"
                | "TERM"
                | "TMPDIR"
                | "SHELL"
                | "USER"
                | "LOGNAME"
        )
}
pub(crate) fn credential_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !allowed_environment(name)
        && !name.starts_with("AREAL_HARNESS_")
        && !matches!(name, "HOME" | "DYLD_INSERT_LIBRARIES" | "LD_PRELOAD")
}
pub(crate) fn validate(inputs: &LaunchInputs, registration: &ProjectRegistration) -> Result<()> {
    ensure!(
        inputs.workspace == registration.workspace,
        "configurationConflict: workspace differs from registration"
    );
    for path in std::iter::once(&inputs.cwd)
        .chain(std::iter::once(&inputs.config_home))
        .chain(inputs.homedir.iter())
        .chain(inputs.config_path.iter())
        .chain(inputs.deployment_path.iter())
        .chain(inputs.options.workspace.iter())
        .chain(inputs.options.data_dir.iter())
        .chain(inputs.options.scratch.iter())
        .chain(inputs.options.config.iter())
        .chain(inputs.options.desktop_config.iter())
        .chain(inputs.options.workgroup_policy.iter())
        .chain(inputs.options.workgroup_toolchain.iter())
        .chain(inputs.options.read_only_path.iter())
        .chain(inputs.options.task_credential_command.iter())
    {
        ensure!(
            path.is_absolute(),
            "invalidRequest: launch paths must be absolute"
        );
    }
    ensure!(
        inputs
            .options
            .workspace
            .as_ref()
            .is_none_or(|v| v == &registration.workspace)
            && inputs
                .options
                .data_dir
                .as_ref()
                .is_none_or(|v| v == &registration.data_dir),
        "configurationConflict: launch binding differs"
    );
    ensure!(
        inputs
            .environment
            .keys()
            .all(|name| allowed_environment(name)),
        "invalidRequest: unsupported environment name"
    );
    for name in &inputs.credential_names {
        ensure!(
            credential_name(name),
            "invalidRequest: invalid credential name"
        );
    }
    Ok(())
}
pub(super) fn config_inputs(
    home: &Path,
    inputs: &LaunchInputs,
    credentials: &BTreeMap<String, String>,
) -> areal_config::ConfigInputs {
    let mut env: BTreeMap<std::ffi::OsString, std::ffi::OsString> = inputs
        .environment
        .iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
    env.insert(
        "AREAL_HARNESS_HOME".into(),
        inputs.config_home.as_os_str().into(),
    );
    env.insert("AREAL_HARNESS_SERVICE_HOME".into(), home.as_os_str().into());
    if let Some(home) = &inputs.homedir {
        env.insert("HOME".into(), home.as_os_str().into());
    }
    for name in &inputs.credential_names {
        if let Some(value) = credentials.get(name) {
            env.insert(name.into(), value.into());
        }
    }
    let args = &inputs.options;
    areal_config::ConfigInputs {
        cwd: inputs.cwd.clone(),
        homedir: inputs.homedir.clone(),
        env,
        config_file: inputs.config_path.clone(),
        overrides: areal_config::ConfigOverrides {
            data_dir: args.data_dir.clone(),
            api_key_env: args.api_key_env.clone(),
            model: args.model.clone(),
            model_provider: args.model_provider.clone(),
            model_endpoint: args.model_endpoint.clone(),
            model_protocol: args.model_protocol.clone(),
            ..Default::default()
        },
    }
}

fn initial_marker(home: &Path, registration: &ProjectRegistration) -> std::path::PathBuf {
    home.join("host/launch")
        .join(storage::digest(registration.project_id.as_bytes()))
        .join("preparation-only.json")
}

pub(crate) fn write_initial(
    home: &Path,
    registration: &ProjectRegistration,
    inputs: &LaunchInputs,
) -> Result<()> {
    let marker = initial_marker(home, registration);
    storage::private_dir(marker.parent().unwrap())?;
    let digest = storage::digest(&serde_json::to_vec(inputs)?);
    storage::write(
        &marker,
        &serde_json::json!({"version":1,"projectId":registration.project_id,"sha256":digest}),
    )?;
    storage::write(&marker.parent().unwrap().join("inputs.json"), inputs)
}

pub(crate) fn preparation_only(home: &Path, registration: &ProjectRegistration) -> Result<bool> {
    let marker = initial_marker(home, registration);
    let Some(proof): Option<serde_json::Value> = storage::read_optional(&marker)? else {
        return Ok(false);
    };
    ensure!(
        proof["version"] == 1
            && proof["projectId"] == registration.project_id
            && proof["sha256"].is_string(),
        "invalid initial launch preparation"
    );
    let inputs: LaunchInputs = storage::read(&marker.parent().unwrap().join("inputs.json"))?;
    Ok(proof["sha256"] == storage::digest(&serde_json::to_vec(&inputs)?))
}

pub(crate) struct PreparedLaunch {
    pub(crate) spec: LaunchSpec,
    pub(crate) saved: LaunchInputs,
    inputs_path: std::path::PathBuf,
    degraded: bool,
}

impl PreparedLaunch {
    /// 仅在旧 Core 已停止准备启动新代际（before_launch）或已确认运行中 Core 指纹匹配后落盘 inputs.json，
    /// 避免换代被 CONFIGURATION_CONFLICT / no_auto_restart 拒绝时用未生效的新配置覆盖旧 Core 的 inputs.json。
    pub(crate) fn commit_inputs(&self) -> Result<()> {
        if !self.degraded {
            storage::write(&self.inputs_path, &self.saved)?;
        } else if matches!(
            std::fs::symlink_metadata(&self.inputs_path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            // 首次启动直接降级且尚无 inputs.json 时，持久化启动输入以供历史建连与后续 refresh_gui 恢复；
            // 若已有 inputs.json（健康记录或需保留的损坏证据），保持原文件不变。
            storage::write(&self.inputs_path, &self.saved)?;
        }
        Ok(())
    }
}

pub(crate) fn prepare_activation_task(
    home: &Path,
    bin: &Path,
    registration: &ProjectRegistration,
    inputs: &LaunchInputs,
    credentials: &BTreeMap<String, String>,
) -> Result<impl FnOnce() -> Result<PreparedLaunch> + Send + use<>> {
    crate::staged_runtime::verify_group("areal-core")?;
    validate(inputs, registration)?;
    // 撤销仅准备证明必须先落盘，不能在启动受理后因Host重启重新宣称从未尝试启动。
    let marker = initial_marker(home, registration);
    match std::fs::remove_file(&marker) {
        Ok(()) => std::fs::File::open(marker.parent().unwrap())?.sync_all()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut saved = inputs.clone();
    let launch_root = home.join("host/launch");
    let directory = launch_root.join(storage::digest(registration.project_id.as_bytes()));
    storage::private_dir(&directory)?;
    let deployment_failure = match (|| -> Result<()> {
        if let Some(source) = &inputs.deployment_path {
            let managed = matches!(
                inputs.schedule_preparation,
                Some(crate::SchedulePreparation::Managed { .. })
            );
            let mut value = snapshot_deployment(source, &directory, Some(&launch_root), managed)?;
            if managed {
                let previous =
                    storage::read_optional::<LaunchInputs>(&directory.join("inputs.json"))?;
                let previous_deployment = match previous {
                    Some(previous)
                        if matches!(
                            previous.schedule_preparation,
                            Some(crate::SchedulePreparation::Managed { .. })
                        ) =>
                    {
                        match previous.deployment_path {
                            Some(source) => Some(snapshot_deployment(
                                &source,
                                &directory,
                                Some(&launch_root),
                                true,
                            )?),
                            None if previous.options.history_only => {
                                // 首次托管资源准备失败生成的只读记录尚未发布过部署，修复后允许直接从新部署恢复。
                                None
                            }
                            None => anyhow::bail!("saved managed launch deployment missing"),
                        }
                    }
                    _ => None,
                };
                let mut retained = BTreeMap::new();
                for deployment in std::iter::once(&value).chain(previous_deployment.as_ref()) {
                    for skill in deployment
                        .get("skills")
                        .and_then(serde_json::Value::as_array)
                        .context("managed deployment skills missing")?
                    {
                        let id = skill["id"]
                            .as_str()
                            .context("deployment skill id missing")?;
                        let revision = skill["revision"]
                            .as_str()
                            .context("deployment skill revision missing")?;
                        retained.insert((id.to_owned(), revision.to_owned()), skill.clone());
                    }
                }
                ensure!(
                    retained.len() <= 512,
                    "skill deployment exceeds 512 retained versions"
                );
                value["skills"] = serde_json::to_value(retained.into_values().collect::<Vec<_>>())?;
            }
            saved.deployment_path = Some(write_deployment_snapshot(&directory, &value)?);
        }
        Ok(())
    })() {
        Ok(()) => None,
        Err(error) => {
            // 只输出固定错误类别与 I/O / JSON 类型，避免日志暴露用户路径或配置内容。
            let io = error.chain().find_map(|cause| {
                cause
                    .downcast_ref::<std::io::Error>()
                    .map(std::io::Error::kind)
            });
            let json = error.chain().find_map(|cause| {
                cause
                    .downcast_ref::<serde_json::Error>()
                    .map(serde_json::Error::classify)
            });
            let reason = error
                .chain()
                .find_map(|cause| match cause.to_string().as_str() {
                    "skill reference escapes its root" => Some("skill_escape"),
                    "skill directory symlinks are unsupported" => Some("skill_directory_symlink"),
                    "skill resources must be regular files" => Some("skill_non_regular_file"),
                    "deployment skill root must be a directory" => Some("skill_not_directory"),
                    "skill deployment exceeds 512 retained versions" => Some("retained_limit"),
                    "invalid stored skill resource" => Some("snapshot_integrity"),
                    _ => None,
                })
                .unwrap_or("unclassified");
            eprintln!(
                "Host launch deployment preparation unavailable; using history-only Core: reason={reason} io={io:?} json={json:?}"
            );
            Some(reason)
        }
    };
    let deployment_ready = deployment_failure.is_none();
    let mut args = saved.options.clone();
    args.workspace = Some(registration.workspace.clone());
    args.data_dir = Some(registration.data_dir.clone());
    args.config = saved.config_path.clone();
    args.desktop_config = saved.deployment_path.clone();
    saved.options = args.clone();
    let config_inputs = config_inputs(home, &saved, credentials);
    let context = LaunchContext {
        cwd: saved.cwd.clone(),
        homedir: saved.homedir.clone(),
        home: home.to_path_buf(),
        environment: config_inputs.env,
    };
    // 启动列表是历史投影，不是执行依赖。缺失凭据由实际模型/工具的执行准入检查。
    if !deployment_ready {
        args.history_only = true;
    }
    // 仅把读取配置和逐文件计算启动指纹交给阻塞线程。启动标记、部署快照与最终提交仍由原请求控制。
    let bin = bin.to_path_buf();
    let inputs_path = directory.join("inputs.json");
    Ok(move || {
        let spec = LaunchSpec::in_context(&args, bin, &context)?;
        let degraded = !deployment_ready || (!saved.options.history_only && spec.args.history_only);
        Ok(PreparedLaunch {
            spec,
            saved,
            inputs_path,
            degraded,
        })
    })
}

#[cfg(test)]
pub(crate) fn prepare(
    home: &Path,
    bin: &Path,
    registration: &ProjectRegistration,
    inputs: &LaunchInputs,
    credentials: &BTreeMap<String, String>,
) -> Result<(LaunchSpec, LaunchInputs)> {
    let task = prepare_activation_task(home, bin, registration, inputs, credentials)?;
    let prepared = task()?;
    prepared.commit_inputs()?;
    Ok((prepared.spec, prepared.saved))
}

pub(crate) fn inputs_identity(inputs: &LaunchInputs) -> Result<serde_json::Value> {
    let mut value = serde_json::to_value(inputs)?;
    if let Some(path) = &inputs.deployment_path {
        let mut deployment: serde_json::Value = storage::read(path)?;
        if let Some(skills) = deployment
            .get_mut("skills")
            .and_then(serde_json::Value::as_array_mut)
        {
            for skill in skills {
                // 同一 id/revision 在启动器中复制成内容寻址不可变快照；实体路径不是逻辑版本身份。
                skill
                    .as_object_mut()
                    .context("invalid deployment skill")?
                    .remove("root");
            }
        }
        value["deploymentPath"] = deployment.clone();
        if inputs.options.desktop_config.as_ref() == Some(path) {
            value["options"]["desktop_config"] = deployment;
        }
    }
    for name in [
        "AREAL_HARNESS_TOOL_EXTENSIONS",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
    ] {
        if let Some(path) = inputs.environment.get(name) {
            value["environment"][name] = serde_json::json!(storage::digest(&std::fs::read(path)?));
        }
    }
    let names: std::collections::BTreeSet<&str> =
        inputs.credential_names.iter().map(String::as_str).collect();
    value["credentialNames"] = serde_json::json!(names);
    Ok(value)
}

/// 仅比对外部配置与本项目已有快照。来源不同的部署和技能不能在探测时写入启动目录。
pub(super) fn matches_external_snapshot(
    source: &Path,
    snapshot: &Path,
    directory: &Path,
) -> Result<bool> {
    let mut value: serde_json::Value = serde_json::from_slice(&std::fs::read(source)?)?;
    if let Some(skills) = value
        .get_mut("skills")
        .and_then(serde_json::Value::as_array_mut)
    {
        for skill in skills {
            let root = skill["root"]
                .as_str()
                .context("deployment skill root missing")?;
            let tree = inspect_skill_tree(&source.parent().unwrap().join(root))?;
            skill["root"] = serde_json::json!(directory.join("skills").join(tree.content_digest));
        }
    }
    Ok(snapshot == deployment_snapshot_path(directory, &value)?
        && storage::read::<serde_json::Value>(snapshot)? == value)
}

pub(super) fn snapshot_external_deployment(
    source: &Path,
    directory: &Path,
) -> Result<std::path::PathBuf> {
    storage::private_dir(directory)?;
    let deployment = snapshot_deployment(source, directory, directory.parent(), false)?;
    write_deployment_snapshot(directory, &deployment)
}

fn deployment_snapshot_path(
    directory: &Path,
    deployment: &serde_json::Value,
) -> Result<std::path::PathBuf> {
    let digest = storage::digest(&serde_json::to_vec(deployment)?);
    Ok(directory.join(format!("deployment-{digest}.json")))
}

fn write_deployment_snapshot(
    directory: &Path,
    deployment: &serde_json::Value,
) -> Result<std::path::PathBuf> {
    let target = deployment_snapshot_path(directory, deployment)?;
    storage::write(&target, deployment)?;
    Ok(target)
}

#[derive(Debug)]
struct SkillSourceFailure(anyhow::Error);
impl std::fmt::Display for SkillSourceFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(formatter)
    }
}
impl std::error::Error for SkillSourceFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.0.as_ref())
    }
}

pub(crate) struct SkillTreeSnapshot {
    pub(crate) content_digest: String,
    entries: Vec<(std::path::PathBuf, String, u32)>,
}

/// 扫描、刷新与启动打包共用同一套技能目录树校验与内容摘要（覆盖相对路径、文件内容与可执行位）。
pub(crate) fn inspect_skill_tree(source: &Path) -> Result<SkillTreeSnapshot> {
    let mut entries = Vec::new();
    areal_config::skills::visit_skill_tree(source, |relative, resolved, _| {
        entries.push((
            relative.to_path_buf(),
            storage::file_digest(resolved)?,
            resolved.metadata()?.permissions().mode() & 0o111,
        ));
        Ok(())
    })?;
    entries.sort();
    let content_digest = storage::digest(&serde_json::to_vec(&entries)?);
    Ok(SkillTreeSnapshot {
        content_digest,
        entries,
    })
}

fn verify_skill_snapshot(target: &Path, expected: &[(std::path::PathBuf, String, u32)]) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(target) else {
        return false;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return false;
    }
    let mut actual = Vec::new();
    let mut pending = vec![target.to_path_buf()];
    while let Some(parent) = pending.pop() {
        let Ok(read_dir) = std::fs::read_dir(&parent) else {
            return false;
        };
        for entry in read_dir {
            let Ok(entry) = entry else {
                return false;
            };
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                return false;
            };
            if meta.file_type().is_symlink() {
                return false;
            }
            if meta.is_dir() {
                pending.push(path);
            } else if meta.is_file() {
                let Ok(relative) = path.strip_prefix(target) else {
                    return false;
                };
                let Ok(digest) = storage::file_digest(&path) else {
                    return false;
                };
                actual.push((
                    relative.to_path_buf(),
                    digest,
                    meta.permissions().mode() & 0o111,
                ));
            } else {
                return false;
            }
        }
    }
    actual.sort();
    actual == expected
}

fn snapshot_deployment(
    source: &Path,
    directory: &Path,
    launch_root: Option<&Path>,
    skip_unreadable_managed_skills: bool,
) -> Result<serde_json::Value> {
    let mut value: serde_json::Value = serde_json::from_slice(&std::fs::read(source)?)?;
    let mut skipped = std::collections::BTreeSet::new();
    if let Some(skills) = value
        .get_mut("skills")
        .and_then(serde_json::Value::as_array_mut)
    {
        let mut retained = Vec::with_capacity(skills.len());
        for mut skill in std::mem::take(skills) {
            let id = skill["id"].as_str().map(str::to_owned);
            let revision = skill["revision"].as_str().map(str::to_owned);
            let snapshot = (|| -> Result<std::path::PathBuf> {
                let original = skill
                    .get("root")
                    .context("deployment skill root missing")?
                    .as_str()
                    .context("deployment skill root must be string")?;
                let root = source.parent().unwrap().join(Path::new(original));
                snapshot_skill_with_launch_root(&root, directory, launch_root)
            })();
            match snapshot {
                Ok(target) => {
                    skill["root"] = serde_json::json!(target);
                    retained.push(skill);
                }
                Err(error)
                    if skip_unreadable_managed_skills
                        && id.as_deref() != Some(crate::builtin_skills::ID)
                        && error.downcast_ref::<SkillSourceFailure>().is_some() =>
                {
                    let io = error.chain().find_map(|cause| {
                        cause
                            .downcast_ref::<std::io::Error>()
                            .map(std::io::Error::kind)
                    });
                    eprintln!(
                        "Host launch skipped unreadable managed skill during snapshot: io={io:?}"
                    );
                    if let (Some(id), Some(revision)) = (id, revision) {
                        skipped.insert((id, revision));
                    }
                }
                Err(error) => return Err(error),
            }
        }
        *skills = retained;
    }
    let mut renamed_profiles = BTreeMap::new();
    if !skipped.is_empty()
        && let Some(profiles) = value
            .get_mut("profiles")
            .and_then(serde_json::Value::as_array_mut)
    {
        for profile in profiles {
            if let Some(refs) = profile
                .get_mut("skills")
                .and_then(serde_json::Value::as_array_mut)
            {
                let before = refs.len();
                refs.retain(|entry| {
                    let key = (
                        entry["id"].as_str().unwrap_or_default().to_owned(),
                        entry["revision"].as_str().unwrap_or_default().to_owned(),
                    );
                    !skipped.contains(&key)
                });
                // 裁剪坏 Skill 后必须生成新 profile revision（维持 resources-<32 hex> 格式），
                // 避免 Core 校验不可变 revision 时拒绝整个部署。
                if refs.len() != before
                    && let (Some(profile_id), Some(old_revision)) = (
                        profile["id"].as_str().map(str::to_owned),
                        profile["revision"].as_str().map(str::to_owned),
                    )
                {
                    let new_revision = next_pruned_profile_revision(profile, &old_revision)?;
                    profile["revision"] = serde_json::json!(new_revision);
                    renamed_profiles.insert((profile_id, old_revision), new_revision);
                }
            }
        }
    }
    // 级联派生受影响 workflow 及其引用 profile 的不可变 revision，防止同一 Core 数据目录重装失败。
    let mut renamed_workflows: BTreeMap<(String, String), String> = BTreeMap::new();
    let max_rounds = value
        .get("profiles")
        .and_then(serde_json::Value::as_array)
        .map_or(0, Vec::len)
        + value
            .get("workflows")
            .and_then(serde_json::Value::as_array)
            .map_or(0, Vec::len)
        + 1;
    let mut converged = false;
    for _ in 0..max_rounds {
        let mut changed = false;
        if !renamed_profiles.is_empty()
            && let Some(workflows) = value
                .get_mut("workflows")
                .and_then(serde_json::Value::as_array_mut)
        {
            for workflow in workflows {
                let mut wf_changed = false;
                if let Some(tasks) = workflow
                    .get_mut("plan")
                    .and_then(|plan| plan.get_mut("tasks"))
                    .and_then(serde_json::Value::as_array_mut)
                {
                    for task in tasks {
                        if let Some(agent_profile) = task
                            .get_mut("configuration")
                            .and_then(|cfg| cfg.get_mut("agentProfile"))
                            .and_then(serde_json::Value::as_object_mut)
                            && let (Some(id), Some(rev)) = (
                                agent_profile.get("id").and_then(serde_json::Value::as_str),
                                agent_profile
                                    .get("revision")
                                    .and_then(serde_json::Value::as_str),
                            )
                            && let Some(new_rev) =
                                renamed_profiles.get(&(id.to_owned(), rev.to_owned()))
                            && new_rev != rev
                        {
                            agent_profile.insert("revision".into(), serde_json::json!(new_rev));
                            wf_changed = true;
                        }
                    }
                }
                if wf_changed
                    && let (Some(wf_id), Some(old_wf_rev)) = (
                        workflow["id"].as_str().map(str::to_owned),
                        workflow["revision"].as_str().map(str::to_owned),
                    )
                {
                    let new_wf_rev = format!(
                        "pruned-{}",
                        &storage::digest(&serde_json::to_vec(&workflow)?)[..32]
                    );
                    workflow["revision"] = serde_json::json!(new_wf_rev);
                    renamed_workflows.insert((wf_id, old_wf_rev), new_wf_rev);
                    changed = true;
                }
            }
        }
        if !renamed_workflows.is_empty()
            && let Some(profiles) = value
                .get_mut("profiles")
                .and_then(serde_json::Value::as_array_mut)
        {
            for profile in profiles {
                let mut profile_changed = false;
                if let Some(wf_ref) = profile
                    .get_mut("workflow")
                    .and_then(serde_json::Value::as_object_mut)
                    && let (Some(wf_id), Some(wf_rev)) = (
                        wf_ref.get("id").and_then(serde_json::Value::as_str),
                        wf_ref.get("revision").and_then(serde_json::Value::as_str),
                    )
                    && let Some(new_wf_rev) =
                        renamed_workflows.get(&(wf_id.to_owned(), wf_rev.to_owned()))
                    && new_wf_rev != wf_rev
                {
                    wf_ref.insert("revision".into(), serde_json::json!(new_wf_rev));
                    profile_changed = true;
                }
                if profile_changed
                    && let (Some(profile_id), Some(old_revision)) = (
                        profile["id"].as_str().map(str::to_owned),
                        profile["revision"].as_str().map(str::to_owned),
                    )
                {
                    let new_revision = next_pruned_profile_revision(profile, &old_revision)?;
                    profile["revision"] = serde_json::json!(new_revision);
                    renamed_profiles.insert((profile_id, old_revision), new_revision);
                    changed = true;
                }
            }
        }
        if !changed {
            converged = true;
            break;
        }
    }
    ensure!(
        converged,
        "cyclic profile and workflow references cannot derive immutable revisions"
    );
    if !renamed_profiles.is_empty() || !renamed_workflows.is_empty() {
        let profile_keys: std::collections::BTreeSet<(String, String)> = value
            .get("profiles")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|p| {
                Some((
                    p["id"].as_str()?.to_owned(),
                    p["revision"].as_str()?.to_owned(),
                ))
            })
            .collect();
        let workflow_keys: std::collections::BTreeSet<(String, String)> = value
            .get("workflows")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|w| {
                Some((
                    w["id"].as_str()?.to_owned(),
                    w["revision"].as_str()?.to_owned(),
                ))
            })
            .collect();
        for workflow in value
            .get("workflows")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            for task in workflow
                .get("plan")
                .and_then(|plan| plan.get("tasks"))
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(agent_profile) = task
                    .get("configuration")
                    .and_then(|cfg| cfg.get("agentProfile"))
                    && let (Some(id), Some(rev)) = (
                        agent_profile["id"].as_str(),
                        agent_profile["revision"].as_str(),
                    )
                {
                    ensure!(
                        profile_keys.contains(&(id.to_owned(), rev.to_owned())),
                        "derived workflow references an unavailable profile revision"
                    );
                }
            }
        }
        for profile in value
            .get("profiles")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(wf_ref) = profile.get("workflow")
                && !wf_ref.is_null()
                && let (Some(id), Some(rev)) = (wf_ref["id"].as_str(), wf_ref["revision"].as_str())
            {
                ensure!(
                    workflow_keys.contains(&(id.to_owned(), rev.to_owned())),
                    "derived profile references an unavailable workflow revision"
                );
            }
        }
    }
    Ok(value)
}

fn next_pruned_profile_revision(profile: &serde_json::Value, old_revision: &str) -> Result<String> {
    let prefix = if profile["allowPluginSkills"] == true || old_revision.starts_with("resources-") {
        "resources"
    } else {
        "pruned"
    };
    Ok(format!(
        "{prefix}-{}",
        &storage::digest(&serde_json::to_vec(profile)?)[..32]
    ))
}

fn quarantine_corrupted_skill_cache(skills_root: &Path, target: &Path, label: &str) {
    let prefix: String = label.chars().take(12).collect();
    let quarantine = skills_root.join(format!(
        ".corrupt-{}-{}",
        prefix,
        uuid::Uuid::new_v4().simple()
    ));
    if std::fs::rename(target, &quarantine).is_err() {
        let _ = std::fs::remove_dir_all(target);
        let _ = std::fs::remove_file(target);
    }
}

#[cfg(test)]
fn snapshot_skill(source: &Path, directory: &Path) -> Result<std::path::PathBuf> {
    snapshot_skill_with_launch_root(source, directory, directory.parent())
}

fn lexical_normalize(path: &Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut normalized = std::path::PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn is_host_skill_cache_parent(
    parent: &Path,
    skills_root: &Path,
    canonical_skills_root: &Path,
    launch_root: Option<&Path>,
    canonical_launch_root: Option<&Path>,
) -> bool {
    let matches_skills = |candidate: &Path| {
        candidate == skills_root
            || candidate == canonical_skills_root
            || (candidate.file_name().and_then(|name| name.to_str()) == Some("skills")
                && candidate
                    .parent()
                    .and_then(Path::parent)
                    .is_some_and(|anc| {
                        launch_root.is_some_and(|root| anc == root)
                            || canonical_launch_root.is_some_and(|root| anc == root)
                    }))
    };
    matches_skills(parent)
}

fn snapshot_skill_with_launch_root(
    source: &Path,
    directory: &Path,
    launch_root: Option<&Path>,
) -> Result<std::path::PathBuf> {
    let skills_root = directory.join("skills");
    storage::private_dir(&skills_root)?;
    let normalized_skills_root = lexical_normalize(&skills_root);
    let canonical_skills_root = skills_root.canonicalize()?;
    let normalized_launch_root = launch_root.map(lexical_normalize);
    let canonical_launch_root = launch_root.and_then(|root| root.canonicalize().ok());
    // 先按词法路径（不解析符号链接）识别缓存归属，防止源项目的 skills/ 父目录被替换为指向外部目录的符号链接后
    // 通过 canonicalize 逃逸到普通外部源分支而失去原目录名与摘要绑定。
    let normalized_source = lexical_normalize(source);
    let lexical_parent = normalized_source.parent();
    let is_lexical_cache = lexical_parent.is_some_and(|parent| {
        is_host_skill_cache_parent(
            parent,
            &normalized_skills_root,
            &canonical_skills_root,
            normalized_launch_root.as_deref(),
            canonical_launch_root.as_deref(),
        )
    });
    let canonical_parent = source
        .parent()
        .and_then(|parent| parent.canonicalize().ok());
    let is_canonical_cache = canonical_parent.as_deref().is_some_and(|parent| {
        is_host_skill_cache_parent(
            parent,
            &normalized_skills_root,
            &canonical_skills_root,
            normalized_launch_root.as_deref(),
            canonical_launch_root.as_deref(),
        )
    });
    let (canonical_source, tree) = if is_lexical_cache || is_canonical_cache {
        let raw_parent = source.parent().ok_or_else(|| {
            anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                "invalid stored skill resource"
            )))
        })?;
        let parent_meta = std::fs::symlink_metadata(raw_parent)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
        if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
            eprintln!(
                "Host launch rejected symlinked or non-directory skill cache parent; refusing to follow"
            );
            return Err(anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                "invalid stored skill resource"
            ))));
        }
        let own_cache = canonical_parent.as_deref() == Some(canonical_skills_root.as_path());
        let expected_digest = source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let entry_meta = std::fs::symlink_metadata(source)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
        if entry_meta.file_type().is_symlink() || !entry_meta.is_dir() {
            if own_cache {
                quarantine_corrupted_skill_cache(&skills_root, source, expected_digest);
            }
            eprintln!(
                "Host launch rejected symlink or non-directory cached skill entry; refusing to follow"
            );
            return Err(anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                "invalid stored skill resource"
            ))));
        }
        let tree = inspect_skill_tree(source)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error)))?;
        if expected_digest != tree.content_digest || !verify_skill_snapshot(source, &tree.entries) {
            if own_cache {
                quarantine_corrupted_skill_cache(&skills_root, source, expected_digest);
            }
            eprintln!(
                "Host launch rejected tampered cached skill snapshot; refusing to republish under old revision"
            );
            return Err(anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                "invalid stored skill resource"
            ))));
        }
        if own_cache {
            return Ok(skills_root.join(&tree.content_digest));
        }
        // 已验真的跨项目/源 worktree 缓存，继续走原子暂存复制到目标项目的独立 skills/<digest>。
        (source.canonicalize()?, tree)
    } else {
        let canonical_source = source
            .canonicalize()
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
        let tree = inspect_skill_tree(&canonical_source)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error)))?;
        (canonical_source, tree)
    };
    let target = skills_root.join(&tree.content_digest);
    if std::fs::symlink_metadata(&target).is_ok() {
        if verify_skill_snapshot(&target, &tree.entries) {
            return Ok(target);
        }
        // 半写中断或损坏的快照目录必须隔离并从健康源重建，不能永久毒化缓存。
        quarantine_corrupted_skill_cache(&skills_root, &target, &tree.content_digest);
        eprintln!("Host launch quarantined corrupted skill snapshot cache; rebuilding from source");
    }
    let staging = skills_root.join(format!(
        ".staging-{}-{}",
        &tree.content_digest[..12],
        uuid::Uuid::new_v4().simple()
    ));
    struct StagingCleanup(Option<std::path::PathBuf>);
    impl Drop for StagingCleanup {
        fn drop(&mut self) {
            if let Some(path) = self.0.take() {
                let _ = std::fs::remove_dir_all(path);
            }
        }
    }
    let mut cleanup = StagingCleanup(Some(staging.clone()));
    storage::private_dir(&staging)?;
    for (relative, expected, executable) in &tree.entries {
        let src = canonical_source.join(relative);
        let destination = staging.join(relative);
        storage::private_dir(destination.parent().unwrap())?;
        let bytes = std::fs::read(&src)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
        if storage::digest(&bytes) != *expected {
            return Err(anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                "skill changed during transfer"
            ))));
        }
        use std::io::Write;
        let mut file = storage::open_private(&destination, true)?;
        file.write_all(&bytes)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600 | *executable))?;
        file.sync_all()?;
        std::fs::File::open(destination.parent().unwrap())?.sync_all()?;
    }
    std::fs::File::open(&staging)?.sync_all()?;
    ensure!(
        verify_skill_snapshot(&staging, &tree.entries),
        "invalid stored skill resource"
    );
    match std::fs::rename(&staging, &target) {
        Ok(()) => {
            cleanup.0 = None;
            std::fs::File::open(&skills_root)?.sync_all()?;
            Ok(target)
        }
        Err(error) => {
            if verify_skill_snapshot(&target, &tree.entries) {
                Ok(target)
            } else {
                Err(error.into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ManagedLaunchFixture {
        temporary: tempfile::TempDir,
        home: std::path::PathBuf,
        bin: std::path::PathBuf,
        registration: ProjectRegistration,
        inputs: LaunchInputs,
    }

    fn managed_launch_fixture() -> ManagedLaunchFixture {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let home = root.join("services");
        let workspace = root.join("workspace");
        let bin = root.join("bin");
        for path in [&workspace, &bin] {
            std::fs::create_dir(path).unwrap();
        }
        for name in [
            "areal",
            "areal-runtime",
            "areal-runtime-fs",
            "areal-runtime-reaper",
        ] {
            std::fs::write(bin.join(name), "fixture").unwrap();
        }
        let registration = ProjectRegistration {
            project_id: "retained-skills".into(),
            workspace: workspace.clone(),
            data_dir: root.join("data"),
            source: ProjectSource::Gui {
                profile: "fixture".into(),
                legacy_project_id: "retained-skills".into(),
            },
            default_binding: false,
        };
        let inputs = LaunchInputs {
            workspace: workspace.clone(),
            cwd: workspace.clone(),
            config_home: root.join("configuration"),
            homedir: Some(root.clone()),
            config_path: None,
            deployment_path: None,
            schedule_preparation: Some(crate::SchedulePreparation::Managed {
                resource_state_path: root.join("resource-state.json"),
                user_managed_skills_root: root.join("user-skills"),
                project_managed_skills_root: workspace.join(".agents/skills"),
                project_resource_scope: "retained-skills".into(),
                default_profile: serde_json::json!({"id": "default", "revision": "v1"}),
            }),
            environment: BTreeMap::new(),
            credential_names: vec![],
            options: LocalArgs::default(),
        };
        ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            inputs,
        }
    }

    #[test]
    fn task_credentials_reject_model_collisions_and_skip_failed_execution_config() {
        let fixture = managed_launch_fixture();
        let config = fixture.home.with_extension("toml");
        std::fs::write(&config, "schema_version = 1").unwrap();
        let names = areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT;
        let context = LaunchContext {
            cwd: fixture.registration.workspace.clone(),
            home: fixture.home.clone(),
            homedir: fixture.inputs.homedir.clone(),
            environment: names
                .iter()
                .map(|name| ((*name).into(), "fixture".into()))
                .collect(),
        };
        let mut args = LocalArgs {
            config: Some(config.clone()),
            data_dir: Some(fixture.registration.data_dir.clone()),
            model: Some("fixture".into()),
            model_endpoint: Some("http://127.0.0.1:1/v1/chat/completions".into()),
            task_credential_command: vec![fixture.bin.join("areal")],
            ..Default::default()
        };
        let spec = LaunchSpec::in_context(&args, fixture.bin.clone(), &context).unwrap();
        assert!(!spec.args.history_only);
        let active = ResolveProject::from_spec(&args, spec.clone(), false).unwrap();
        assert_eq!(active.credentials.len(), names.len());
        args.api_key_env = Some(names[0].into());
        let error = ResolveProject::from_spec(&args, spec.clone(), false)
            .err()
            .unwrap();
        assert!(
            error
                .to_string()
                .contains("cannot also be model credentials")
        );

        // 解析启动参数后，配置文件可能在收集凭据前损坏。
        args.api_key_env = None;
        std::fs::write(&config, "[model").unwrap();
        assert!(
            ResolveProject::from_spec(&args, spec.clone(), true)
                .err()
                .unwrap()
                .to_string()
                .contains("config validate")
        );
        let degraded = ResolveProject::from_spec(&args, spec, false).unwrap();
        assert!(degraded.credentials.is_empty());
        assert!(degraded.launch_inputs.credential_names.is_empty());
    }

    #[test]
    fn missing_execution_deployment_keeps_registered_history_readable() {
        let mut fixture = managed_launch_fixture();
        fixture.inputs.deployment_path = Some(fixture.home.join("removed-deployment.json"));
        let (spec, saved) = prepare(
            &fixture.home,
            &fixture.bin,
            &fixture.registration,
            &fixture.inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(spec.args.history_only);
        assert_eq!(
            spec.args.data_dir.as_ref(),
            Some(&fixture.registration.data_dir)
        );
        assert_eq!(saved.deployment_path, fixture.inputs.deployment_path);
    }

    #[test]
    fn missing_credentials_do_not_block_history_service() {
        let mut fixture = managed_launch_fixture();
        fixture.inputs.options.model = Some("fixture".into());
        fixture.inputs.options.model_endpoint =
            Some("http://127.0.0.1:1/v1/chat/completions".into());
        fixture.inputs.options.api_key_env = Some("AREAL_CREDENTIAL_missing".into());
        fixture.inputs.credential_names = vec!["AREAL_CREDENTIAL_missing".into()];
        let (spec, _) = prepare(
            &fixture.home,
            &fixture.bin,
            &fixture.registration,
            &fixture.inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(
            !spec
                .context
                .unwrap()
                .environment
                .contains_key(std::ffi::OsStr::new("AREAL_CREDENTIAL_missing"))
        );
        fixture
            .inputs
            .credential_names
            .push("AREAL_CREDENTIAL_removed_provider".into());
        fixture.inputs.credential_names.push("MCP_SECRET".into());
        let (spec, _) = prepare(
            &fixture.home,
            &fixture.bin,
            &fixture.registration,
            &fixture.inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        let environment = spec.context.unwrap().environment;
        assert!(!environment.contains_key(std::ffi::OsStr::new("MCP_SECRET")));
        assert!(
            !environment.contains_key(std::ffi::OsStr::new("AREAL_CREDENTIAL_removed_provider"))
        );
    }

    #[test]
    fn remote_profile_preserves_external_reference_without_reading_deployment() {
        let mut fixture = managed_launch_fixture();
        fixture.inputs.deployment_path = Some(fixture.temporary.path().join("absent.json"));
        fixture.inputs.schedule_preparation = Some(crate::SchedulePreparation::External {
            default_profile: Some(serde_json::json!({"id":"flow","revision":"v1"})),
        });
        assert_eq!(
            remote_profile(&fixture.inputs).unwrap(),
            Some(areal_protocol::desktop::VersionRef {
                id: "flow".into(),
                revision: "v1".into()
            })
        );
        fixture.inputs.schedule_preparation = Some(crate::SchedulePreparation::External {
            default_profile: None,
        });
        assert_eq!(remote_profile(&fixture.inputs).unwrap(), None);
        fixture.inputs.schedule_preparation = None;
        assert_eq!(remote_profile(&fixture.inputs).unwrap(), None);
    }

    #[test]
    fn remote_profile_selects_unique_saved_managed_revision_without_materializing() {
        let mut fixture = managed_launch_fixture();
        let path = fixture.temporary.path().join("saved-deployment.json");
        let revision = format!("resources-{}", "a".repeat(32));
        let deployment = serde_json::json!({"profiles":[{"id":"standard","revision":"base"},{"id":"standard","revision":revision,"allowPluginSkills":true}]});
        storage::write(&path, &deployment).unwrap();
        fixture.inputs.deployment_path = Some(path.clone());
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            remote_profile(&fixture.inputs).unwrap(),
            Some(areal_protocol::desktop::VersionRef {
                id: "standard".into(),
                revision
            })
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(!fixture.home.exists());
    }

    #[test]
    fn remote_profile_rejects_missing_ambiguous_or_unproven_managed_selection() {
        let mut fixture = managed_launch_fixture();
        let path = fixture.temporary.path().join("saved-deployment.json");
        fixture.inputs.deployment_path = Some(path.clone());
        assert!(remote_profile(&fixture.inputs).is_err());
        let base = serde_json::json!({"id":"standard","revision":"base"});
        let derived = serde_json::json!({"id":"standard","revision":format!("resources-{}", "a".repeat(32)),"allowPluginSkills":true});
        for profiles in [
            serde_json::json!([base]),
            serde_json::json!([derived]),
            serde_json::json!([base, derived, derived]),
            serde_json::json!([base,{"id":"standard","revision":"resources-short","allowPluginSkills":true}]),
            serde_json::json!([base,{"id":"other","revision":format!("resources-{}", "b".repeat(32)),"allowPluginSkills":true}]),
        ] {
            storage::write(&path, &serde_json::json!({"profiles":profiles})).unwrap();
            assert!(remote_profile(&fixture.inputs).is_err());
        }
    }

    #[test]
    fn managed_launch_retains_skill_revisions_across_gui_and_host_deployments() {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let root = temporary.path().canonicalize().unwrap();
        let mut snapshots = BTreeMap::new();
        for (generation, revision) in [("gui-v1", "v1"), ("host-v2", "v2"), ("gui-v3", "v3")] {
            let source = tempfile::tempdir_in(&root).unwrap();
            let skill_root = source.path().join("skill");
            std::fs::create_dir(&skill_root).unwrap();
            std::fs::write(skill_root.join("SKILL.md"), generation).unwrap();
            let deployment_path = source.path().join("deployment.json");
            storage::write(&deployment_path, &serde_json::json!({
                "profiles": [{"id": "default", "revision": generation, "skills": [{"id": "managed-skill", "revision": revision}]}],
                "skills": [{
                    "id": "managed-skill", "revision": revision, "root": "skill"
                }]
            })).unwrap();
            inputs.deployment_path = Some(deployment_path);
            let (_, saved) =
                prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
            let deployment: serde_json::Value =
                storage::read(saved.deployment_path.as_ref().unwrap()).unwrap();
            let skills = deployment["skills"].as_array().unwrap();
            assert_eq!(skills.len(), snapshots.len() + 1, "{generation}");
            for skill in skills {
                let revision = skill["revision"].as_str().unwrap().to_owned();
                let snapshot = std::path::PathBuf::from(skill["root"].as_str().unwrap());
                if let Some(previous) = snapshots.get(&revision) {
                    assert_eq!(&snapshot, previous);
                } else {
                    snapshots.insert(revision, snapshot);
                }
            }
            drop(source);
            for (revision, snapshot) in &snapshots {
                assert_eq!(
                    std::fs::read_to_string(snapshot.join("SKILL.md")).unwrap(),
                    format!(
                        "{}-{revision}",
                        if revision == "v2" { "host" } else { "gui" }
                    )
                );
                assert_eq!(
                    std::fs::metadata(snapshot).unwrap().permissions().mode() & 0o077,
                    0
                );
            }
        }
    }

    #[test]
    fn managed_launch_preserves_corrupt_deployment_evidence_and_serves_only_history() {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let source = temporary.path().join("deployment.json");
        storage::write(&source, &serde_json::json!({"skills": []})).unwrap();
        inputs.deployment_path = Some(source);
        let (_, saved) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let saved_inputs = home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()))
            .join("inputs.json");
        std::fs::write(&saved_inputs, "invalid json").unwrap();
        assert!(
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new())
                .unwrap()
                .0
                .args
                .history_only
        );
        assert_eq!(
            std::fs::read_to_string(&saved_inputs).unwrap(),
            "invalid json"
        );
        storage::write(&saved_inputs, &saved).unwrap();
        let previous_deployment = saved.deployment_path.unwrap();
        for corrupt in ["invalid json", "{}", "{\"skills\":{}}"] {
            std::fs::write(&previous_deployment, corrupt).unwrap();
            assert!(
                prepare(&home, &bin, &registration, &inputs, &BTreeMap::new())
                    .unwrap()
                    .0
                    .args
                    .history_only
            );
            assert_eq!(
                std::fs::read_to_string(&previous_deployment).unwrap(),
                corrupt
            );
        }
        std::fs::remove_file(previous_deployment).unwrap();
        assert!(
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new())
                .unwrap()
                .0
                .args
                .history_only
        );
    }

    #[test]
    fn managed_launch_unions_skill_identities_with_immutable_snapshots_and_a_capacity_limit() {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let source_root = temporary.path().join("skill");
        std::fs::create_dir(&source_root).unwrap();
        std::fs::write(source_root.join("SKILL.md"), "original").unwrap();
        let source = temporary.path().join("deployment.json");
        inputs.deployment_path = Some(source.clone());
        storage::write(
            &source,
            &serde_json::json!({"skills": [{"id": "managed", "revision": "v1", "root": "skill"}]}),
        )
        .unwrap();
        let (_, saved) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let first: serde_json::Value =
            storage::read(saved.deployment_path.as_ref().unwrap()).unwrap();
        std::fs::write(source_root.join("SKILL.md"), "changed").unwrap();
        let skills: Vec<_> = (1..=512).map(|version| serde_json::json!({"id": "managed", "revision": format!("v{version}"), "root": "skill"})).collect();
        storage::write(&source, &serde_json::json!({"skills": skills})).unwrap();
        let (_, saved) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let deployment: serde_json::Value =
            storage::read(saved.deployment_path.as_ref().unwrap()).unwrap();
        assert_eq!(deployment["skills"].as_array().unwrap().len(), 512);
        assert_eq!(
            deployment["skills"]
                .as_array()
                .unwrap()
                .iter()
                .find(|skill| skill["revision"] == "v1")
                .unwrap(),
            &first["skills"][0]
        );
        storage::write(&source, &serde_json::json!({"skills": [{"id": "managed", "revision": "v513", "root": "skill"}]})).unwrap();
        let (spec, _) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(spec.args.history_only);
        let retained: serde_json::Value =
            storage::read(saved.deployment_path.as_ref().unwrap()).unwrap();
        assert_eq!(retained, deployment);
    }

    #[test]
    fn external_launch_replaces_the_deployment_without_reading_managed_history() {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let source = temporary.path().join("deployment.json");
        storage::write(&source, &serde_json::json!({"skills": []})).unwrap();
        inputs.deployment_path = Some(source.clone());
        prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let saved_inputs = home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()))
            .join("inputs.json");
        std::fs::write(saved_inputs, "invalid json").unwrap();
        inputs.schedule_preparation = Some(crate::SchedulePreparation::External {
            default_profile: None,
        });
        let (_, saved) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let deployment: serde_json::Value =
            storage::read(saved.deployment_path.as_ref().unwrap()).unwrap();
        assert_eq!(deployment["skills"], serde_json::json!([]));
    }
    #[test]
    fn launch_preserves_configuration_home_separate_from_service_registry() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let home = root.join("services");
        let config_home = root.join("configuration");
        let workspace = root.join("workspace");
        let bin = root.join("bin");
        for path in [&config_home, &workspace, &bin] {
            std::fs::create_dir(path).unwrap();
        }
        for name in [
            "areal",
            "areal-runtime",
            "areal-runtime-fs",
            "areal-runtime-reaper",
        ] {
            std::fs::write(bin.join(name), "fixture").unwrap();
        }
        let registration = ProjectRegistration {
            project_id: "separate-homes".into(),
            workspace: workspace.clone(),
            data_dir: root.join("data"),
            source: ProjectSource::Cli,
            default_binding: false,
        };
        let inputs = LaunchInputs {
            workspace: workspace.clone(),
            cwd: workspace,
            config_home: config_home.clone(),
            homedir: None,
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: BTreeMap::new(),
            credential_names: vec![],
            options: LocalArgs::default(),
        };
        let (spec, saved) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        let context = spec.context.unwrap();
        let config = areal_config::load_management_config(&areal_config::ConfigInputs {
            cwd: context.cwd,
            homedir: context.homedir,
            env: context.environment,
            config_file: spec.args.config,
            overrides: Default::default(),
        })
        .unwrap();
        assert_eq!(config.home, config_home);
        assert_eq!(spec.home, home);
        assert_eq!(saved.config_home, config_home);
    }
    #[test]
    fn configuration_environment_keeps_budget_keys_and_excludes_unregistered_secrets() {
        for name in [
            "AREAL_HARNESS_CONTEXT_TARGET_TOKENS",
            "AREAL_HARNESS_MAX_OUTPUT_TOKENS",
            "AREAL_HARNESS_SUMMARY_MAX_OUTPUT_TOKENS",
            "AREAL_MODEL_ENDPOINT",
            "SSL_CERT_FILE",
            "LANG",
        ] {
            assert!(allowed_environment(name), "{name}");
        }
        for name in [
            "AREAL_HARNESS_API_KEY",
            "AREAL_HARNESS_FIXTURE_PROJECT",
            "AREAL_SERVICE_OWNER",
            "AREAL_HARNESS_CONFIG",
            "CUSTOM_API_KEY",
        ] {
            assert!(!allowed_environment(name), "{name}");
        }
    }
    #[test]
    fn transferred_skill_retains_nested_resources_and_executable_after_source_removal() {
        let source = tempfile::tempdir().unwrap();
        let root = source.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("scripts")).unwrap();
        std::fs::write(root.join("SKILL.md"), "skill").unwrap();
        std::fs::write(root.join("scripts/run.sh"), "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(
            root.join("scripts/run.sh"),
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        let host = tempfile::tempdir().unwrap();
        let target = snapshot_skill(&root, host.path()).unwrap();
        assert_eq!(target, snapshot_skill(&root, host.path()).unwrap());
        drop(source);
        assert_eq!(
            std::fs::read_to_string(target.join("SKILL.md")).unwrap(),
            "skill"
        );
        assert_eq!(
            std::fs::metadata(target.join("scripts/run.sh"))
                .unwrap()
                .permissions()
                .mode()
                & 0o100,
            0o100
        );
        assert!(
            std::process::Command::new(target.join("scripts/run.sh"))
                .status()
                .unwrap()
                .success()
        );
    }

    #[test]
    fn corrupted_skill_snapshot_cache_is_quarantined_and_rebuilt_from_healthy_source() {
        let source = tempfile::tempdir().unwrap();
        let root = source.path().canonicalize().unwrap();
        std::fs::write(root.join("SKILL.md"), "healthy skill content").unwrap();
        let host = tempfile::tempdir().unwrap();
        let target = snapshot_skill(&root, host.path()).unwrap();
        // 模拟上次写入半途中断留下的损坏缓存文件。
        std::fs::write(target.join("SKILL.md"), "truncated-corrupt-bytes").unwrap();
        let rebuilt = snapshot_skill(&root, host.path()).unwrap();
        assert_eq!(rebuilt, target);
        assert_eq!(
            std::fs::read_to_string(rebuilt.join("SKILL.md")).unwrap(),
            "healthy skill content"
        );
        // 损坏缓存应被隔离保留在 .corrupt-* 目录，不永久阻塞后续启动。
        let quarantined: Vec<_> = std::fs::read_dir(host.path().join("skills"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".corrupt-"))
            .collect();
        assert_eq!(quarantined.len(), 1);
    }

    #[test]
    fn corrupted_cached_skill_from_saved_inputs_is_quarantined_and_not_republished_under_old_revision()
     {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let skill_dir = temporary.path().join("external-skill");
        std::fs::create_dir_all(skill_dir.join("scripts")).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "healthy skill").unwrap();
        std::fs::write(
            skill_dir.join("scripts/run.sh"),
            "#!/bin/sh\necho original\n",
        )
        .unwrap();
        let source = temporary.path().join("deployment.json");
        storage::write(
            &source,
            &serde_json::json!({
                "profiles": [{"id": "default", "revision": "p1", "skills": [{"id": "ext", "revision": "rev-original"}]}],
                "skills": [{"id": "ext", "revision": "rev-original", "root": skill_dir}]
            }),
        )
        .unwrap();
        inputs.schedule_preparation = None;
        inputs.deployment_path = Some(source);
        let (spec1, saved1) =
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(!spec1.args.history_only);
        let published_deployment: serde_json::Value =
            storage::read(saved1.deployment_path.as_ref().unwrap()).unwrap();
        let cached_root =
            std::path::PathBuf::from(published_deployment["skills"][0]["root"].as_str().unwrap());
        let skills_root = cached_root.parent().unwrap().to_path_buf();
        let original_digest = cached_root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();

        // 截断已发布缓存中的脚本（仍可读，但内容与目录摘要不符），再从已保存的 inputs 启动。
        std::fs::write(cached_root.join("scripts/run.sh"), "corrupted-truncated").unwrap();
        let (spec2, _) = prepare(&home, &bin, &registration, &saved1, &BTreeMap::new()).unwrap();
        assert!(
            spec2.args.history_only,
            "corrupted cached skill must never be republished under old revision"
        );
        // 不得生成新摘要目录替代旧 revision，原损坏缓存应被隔离到 .corrupt-*。
        let entries: Vec<String> = std::fs::read_dir(&skills_root)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert!(entries.iter().all(|name| name.starts_with(".corrupt-")));
        assert!(!entries.iter().any(|name| name == &original_digest));

        // 场景 2：将 skills/<digestA> 替换成指向另一份有效快照 skills/<digestB> 的符号链接时，
        // 必须在 canonicalize 之前识别并隔离原符号链接，绝不能让 rev-original 绑定到 digestB。
        use std::os::unix::fs::symlink;
        let other_skill_dir = temporary.path().join("other-valid-skill");
        std::fs::create_dir_all(&other_skill_dir).unwrap();
        std::fs::write(other_skill_dir.join("SKILL.md"), "different valid skill").unwrap();
        let launch_dir = home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()));
        let other_cached = snapshot_skill(&other_skill_dir, &launch_dir).unwrap();
        symlink(&other_cached, &cached_root).unwrap();
        let (spec3, _) = prepare(&home, &bin, &registration, &saved1, &BTreeMap::new()).unwrap();
        assert!(
            spec3.args.history_only,
            "symlink at skills/<digest> redirecting to another valid snapshot must be rejected"
        );
        assert!(other_cached.is_dir(), "target snapshot must remain intact");
        assert!(std::fs::symlink_metadata(&cached_root).is_err());

        // 场景 3（跨 worktree 继承源项目保存的启动输入）：源项目缓存被截断或替换为符号链接时，
        // 子 worktree 必须同样按源缓存目录名校验摘要并拒绝复制篡改内容到原 revision。
        let child_registration = ProjectRegistration {
            project_id: "child-worktree-project".into(),
            workspace: temporary.path().join("child-ws"),
            data_dir: temporary.path().join("child-data"),
            ..registration.clone()
        };
        std::fs::create_dir_all(&child_registration.workspace).unwrap();
        let mut child_inputs = saved1.clone();
        child_inputs.workspace = child_registration.workspace.clone();
        child_inputs.cwd = child_registration.workspace.clone();
        child_inputs.options.workspace = Some(child_registration.workspace.clone());
        child_inputs.options.data_dir = Some(child_registration.data_dir.clone());
        symlink(&other_cached, &cached_root).unwrap();
        let (child_symlink_spec, _) = prepare(
            &home,
            &bin,
            &child_registration,
            &child_inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(
            child_symlink_spec.args.history_only,
            "child worktree must reject symlinked source project skill cache"
        );
        std::fs::remove_file(&cached_root).unwrap();
        std::fs::create_dir_all(&cached_root).unwrap();
        std::fs::write(
            cached_root.join("SKILL.md"),
            "tampered cross-worktree bytes",
        )
        .unwrap();
        let (child_tampered_spec, _) = prepare(
            &home,
            &bin,
            &child_registration,
            &child_inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(
            child_tampered_spec.args.history_only,
            "child worktree must reject tampered source project skill cache"
        );

        // 场景 4：源项目的 skills/ 父目录本身被替换成指向外部目录的符号链接时，
        // 必须按保存路径先识别为 Host 缓存并拒绝跟随，不能落入普通外部源分支重发布。
        let external_skills_dir = temporary.path().join("external-skills-mirror");
        std::fs::create_dir_all(external_skills_dir.join(&original_digest)).unwrap();
        std::fs::write(
            external_skills_dir.join(&original_digest).join("SKILL.md"),
            "redirected external skill content",
        )
        .unwrap();
        std::fs::remove_dir_all(&skills_root).unwrap();
        symlink(&external_skills_dir, &skills_root).unwrap();
        let (child_parent_symlink_spec, _) = prepare(
            &home,
            &bin,
            &child_registration,
            &child_inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(
            child_parent_symlink_spec.args.history_only,
            "child worktree must reject symlinked source skills/ parent directory"
        );
    }

    #[test]
    fn cyclic_profile_and_workflow_pruning_fails_closed_without_dangling_references() {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let builtin_dir = temporary.path().join("builtin-cycle");
        std::fs::create_dir_all(&builtin_dir).unwrap();
        std::fs::write(builtin_dir.join("SKILL.md"), "builtin").unwrap();
        let missing_opt = temporary.path().join("missing-opt");
        let source = temporary.path().join("cyclic-deployment.json");
        let initial_rev = format!("resources-{}", "b".repeat(32));
        storage::write(
            &source,
            &serde_json::json!({
                "profiles": [
                    {
                        "id": "default",
                        "revision": initial_rev,
                        "displayName": "Default",
                        "instructions": "base",
                        "allowPluginSkills": true,
                        "workflow": {"id": "wf-cycle", "revision": "w1"},
                        "skills": [
                            {"id": crate::builtin_skills::ID, "revision": "builtin-r1"},
                            {"id": "optional", "revision": "opt-r1"}
                        ]
                    }
                ],
                "workflows": [
                    {
                        "id": "wf-cycle",
                        "revision": "w1",
                        "displayName": "Cyclic Workflow",
                        "plan": {
                            "objective": "cycle",
                            "tasks": [{
                                "id": "step_1",
                                "instruction": "do work",
                                "writes": [],
                                "depends": [],
                                "integrationDepends": [],
                                "checks": [],
                                "configuration": {
                                    "agentProfile": {"id": "default", "revision": initial_rev}
                                }
                            }]
                        }
                    }
                ],
                "skills": [
                    {"id": crate::builtin_skills::ID, "revision": "builtin-r1", "root": builtin_dir},
                    {"id": "optional", "revision": "opt-r1", "root": missing_opt}
                ]
            }),
        )
        .unwrap();
        inputs.deployment_path = Some(source);
        let (spec, _) = prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(
            spec.args.history_only,
            "cyclic profile<->workflow pruning must fail closed instead of emitting dangling references"
        );
    }

    #[tokio::test]
    async fn managed_pruned_skill_recomputes_profile_revision_and_reinstalls_in_same_core_data_dir()
    {
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let builtin_dir = temporary.path().join("builtin-skill");
        std::fs::create_dir_all(&builtin_dir).unwrap();
        std::fs::write(
            builtin_dir.join("SKILL.md"),
            "---\nname: Builtin\ndescription: builtin\n---\nbody",
        )
        .unwrap();
        let opt_dir = temporary.path().join("optional-skill");
        std::fs::create_dir_all(&opt_dir).unwrap();
        std::fs::write(
            opt_dir.join("SKILL.md"),
            "---\nname: Optional\ndescription: optional\n---\nbody",
        )
        .unwrap();
        let source = temporary.path().join("managed-deployment.json");
        let base_profile = serde_json::json!({
            "id": "default",
            "revision": "base-v1",
            "displayName": "Default",
            "instructions": "base",
            "skills": []
        });
        let initial_rev = format!("resources-{}", "a".repeat(32));
        let derived_profile = serde_json::json!({
            "id": "default",
            "revision": initial_rev,
            "displayName": "Default",
            "instructions": "base",
            "allowPluginSkills": true,
            "skills": [
                {"id": crate::builtin_skills::ID, "revision": "builtin-r1"},
                {"id": "optional", "revision": "opt-r1"}
            ]
        });
        let runner_profile = serde_json::json!({
            "id": "runner",
            "revision": "runner-v1",
            "displayName": "Runner",
            "instructions": "runs workflow",
            "workflow": {"id": "wf-1", "revision": "wf-v1"},
            "skills": []
        });
        let workflow = serde_json::json!({
            "id": "wf-1",
            "revision": "wf-v1",
            "displayName": "Workflow 1",
            "plan": {
                "objective": "run task with managed profile",
                "tasks": [{
                    "id": "step_1",
                    "instruction": "do work",
                    "writes": [],
                    "depends": [],
                    "integrationDepends": [],
                    "checks": [],
                    "configuration": {
                        "agentProfile": {"id": "default", "revision": initial_rev}
                    }
                }]
            }
        });
        storage::write(
            &source,
            &serde_json::json!({
                "profiles": [base_profile, derived_profile, runner_profile],
                "workflows": [workflow],
                "skills": [
                    {"id": crate::builtin_skills::ID, "revision": "builtin-r1", "root": builtin_dir},
                    {"id": "optional", "revision": "opt-r1", "root": opt_dir}
                ]
            }),
        )
        .unwrap();
        inputs.deployment_path = Some(source);
        let (spec1, saved1) =
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(!spec1.args.history_only);
        assert_eq!(
            remote_profile(&saved1).unwrap().unwrap().revision,
            initial_rev
        );

        // 先在真实 Core 数据目录安装原 profile 与 workflow，建立不可变 revision 记录。
        let core_data = temporary.path().join("core-data");
        {
            let engine = areal_engine::Engine::open(
                &core_data,
                std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
                areal_engine::Limits::default(),
            )
            .unwrap();
            engine
                .install_deployment(saved1.deployment_path.as_ref().unwrap())
                .unwrap();
            assert!(engine.execution_enabled());
            engine.shutdown().await;
        }

        // 损坏已发布缓存中的非内置 Skill，再用保存输入重新准备并安装到同一个 Core 数据目录。
        let dep1: serde_json::Value =
            storage::read(saved1.deployment_path.as_ref().unwrap()).unwrap();
        let opt_cached = std::path::PathBuf::from(
            dep1["skills"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == "optional")
                .unwrap()["root"]
                .as_str()
                .unwrap(),
        );
        std::fs::write(opt_cached.join("SKILL.md"), "corrupted-optional-skill").unwrap();

        let (spec2, saved2) =
            prepare(&home, &bin, &registration, &saved1, &BTreeMap::new()).unwrap();
        assert!(!spec2.args.history_only);
        let next_profile = remote_profile(&saved2).unwrap().unwrap();
        assert_ne!(next_profile.revision, initial_rev);
        let dep2: serde_json::Value =
            storage::read(saved2.deployment_path.as_ref().unwrap()).unwrap();
        let new_wf_rev = dep2["workflows"][0]["revision"].as_str().unwrap();
        assert_ne!(new_wf_rev, "wf-v1");
        let runner_after = dep2["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "runner")
            .unwrap();
        assert_eq!(
            runner_after["workflow"]["revision"].as_str(),
            Some(new_wf_rev)
        );
        assert_ne!(runner_after["revision"].as_str(), Some("runner-v1"));

        let reopened = areal_engine::Engine::open(
            &core_data,
            std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
            areal_engine::Limits::default(),
        )
        .unwrap();
        reopened
            .install_deployment(saved2.deployment_path.as_ref().unwrap())
            .unwrap();
        assert!(reopened.execution_enabled());
        reopened.shutdown().await;
    }

    #[test]
    fn first_degraded_launch_persists_inputs_while_existing_inputs_are_preserved() {
        use std::os::unix::fs::symlink;
        let ManagedLaunchFixture {
            temporary,
            home,
            bin,
            registration,
            mut inputs,
        } = managed_launch_fixture();
        let launch_dir = home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()));
        let inputs_path = launch_dir.join("inputs.json");
        assert!(!inputs_path.exists());

        // 空启动目录首次启动直接因失效 workgroup_policy 降级：必须落盘 inputs.json 供历史建连与后续恢复。
        let policy = temporary.path().join("missing-workgroup-policy.json");
        inputs.options.workgroup_policy = Some(policy.clone());
        let source = temporary.path().join("deployment.json");
        storage::write(&source, &serde_json::json!({"skills": []})).unwrap();
        inputs.deployment_path = Some(source.clone());
        let (first_spec, _) =
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(first_spec.args.history_only);
        assert!(
            inputs_path.is_file(),
            "first degraded launch from an empty launch dir must persist inputs.json for history connect & recovery"
        );
        let persisted_first: LaunchInputs = storage::read(&inputs_path).unwrap();
        assert!(persisted_first.schedule_preparation.is_some());

        // 修复策略文件后，健康启动正常提交并恢复可执行。
        storage::write(&policy, &serde_json::json!({})).unwrap();
        let (healthy_spec, saved) =
            prepare(&home, &bin, &registration, &inputs, &BTreeMap::new()).unwrap();
        assert!(!healthy_spec.args.history_only);
        let healthy_bytes = std::fs::read(&inputs_path).unwrap();

        // 已有 inputs.json 时再次因外部 Skill 逃逸降级：保留既有 inputs.json，原地移除逃逸链接后可直接恢复。
        let ext_skill = temporary.path().join("escaping-skill");
        std::fs::create_dir_all(&ext_skill).unwrap();
        std::fs::write(ext_skill.join("SKILL.md"), "ok").unwrap();
        let outside = temporary.path().join("outside-secret");
        std::fs::write(&outside, "secret").unwrap();
        let bad_link = ext_skill.join("leak.txt");
        symlink(&outside, &bad_link).unwrap();
        let ext_deployment = temporary.path().join("ext-deployment.json");
        storage::write(
            &ext_deployment,
            &serde_json::json!({"skills": [{"id": "ext", "revision": "r1", "root": ext_skill}]}),
        )
        .unwrap();
        let mut ext_inputs = saved.clone();
        ext_inputs.schedule_preparation = None;
        ext_inputs.deployment_path = Some(ext_deployment);
        let (bad_spec, _) =
            prepare(&home, &bin, &registration, &ext_inputs, &BTreeMap::new()).unwrap();
        assert!(bad_spec.args.history_only);
        assert_eq!(std::fs::read(&inputs_path).unwrap(), healthy_bytes);

        std::fs::remove_file(&bad_link).unwrap();
        let (fixed_spec, _) =
            prepare(&home, &bin, &registration, &ext_inputs, &BTreeMap::new()).unwrap();
        assert!(!fixed_spec.args.history_only);
    }
}
