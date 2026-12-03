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
        let spec = LaunchSpec::resolve(args)?;
        let context = spec.context.as_ref().unwrap();
        let (config, _) = areal_config::load_service_config(&areal_config::ConfigInputs {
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
        if !args.task_credential_command.is_empty() {
            // 任务凭据仅交给显式声明的程序，值沿内存凭据通道传递，不进入启动记录。
            references.extend(areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT);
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
            !name.is_empty()
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && !allowed_environment(name)
                && !name.starts_with("AREAL_HARNESS_")
                && !matches!(
                    name.as_str(),
                    "HOME" | "DYLD_INSERT_LIBRARIES" | "LD_PRELOAD"
                ),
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

pub(crate) fn prepare(
    home: &Path,
    bin: &Path,
    registration: &ProjectRegistration,
    inputs: &LaunchInputs,
    credentials: &BTreeMap<String, String>,
) -> Result<(LaunchSpec, LaunchInputs)> {
    validate(inputs, registration)?;
    // 撤销仅准备证明必须先落盘，不能在启动受理后因Host重启重新宣称从未尝试启动。
    let marker = initial_marker(home, registration);
    match std::fs::remove_file(&marker) {
        Ok(()) => std::fs::File::open(marker.parent().unwrap())?.sync_all()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut saved = inputs.clone();
    let directory = home
        .join("host/launch")
        .join(storage::digest(registration.project_id.as_bytes()));
    storage::private_dir(&directory)?;
    let deployment_ready = match (|| -> Result<()> {
        if let Some(source) = &inputs.deployment_path {
            let managed = matches!(
                inputs.schedule_preparation,
                Some(crate::SchedulePreparation::Managed { .. })
            );
            let mut value = snapshot_deployment(source, &directory, managed)?;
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
                        let source = previous
                            .deployment_path
                            .context("saved managed launch deployment missing")?;
                        Some(snapshot_deployment(&source, &directory, false)?)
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
        Ok(()) => true,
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
                    _ => None,
                })
                .unwrap_or("unclassified");
            eprintln!(
                "Host launch deployment preparation unavailable; using history-only Core: reason={reason} io={io:?} json={json:?}"
            );
            false
        }
    };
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
    let spec = LaunchSpec::in_context(&args, bin.to_path_buf(), &context)?;
    if deployment_ready {
        storage::write(&directory.join("inputs.json"), &saved)?;
    }
    Ok((spec, saved))
}

pub(super) fn snapshot_external_deployment(
    source: &Path,
    directory: &Path,
) -> Result<std::path::PathBuf> {
    storage::private_dir(directory)?;
    let deployment = snapshot_deployment(source, directory, false)?;
    write_deployment_snapshot(directory, &deployment)
}

fn write_deployment_snapshot(
    directory: &Path,
    deployment: &serde_json::Value,
) -> Result<std::path::PathBuf> {
    let digest = storage::digest(&serde_json::to_vec(deployment)?);
    let target = directory.join(format!("deployment-{digest}.json"));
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

fn snapshot_deployment(
    source: &Path,
    directory: &Path,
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
                let root = source
                    .parent()
                    .unwrap()
                    .join(Path::new(original))
                    .canonicalize()
                    .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
                snapshot_skill(&root, directory)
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
                refs.retain(|entry| {
                    let key = (
                        entry["id"].as_str().unwrap_or_default().to_owned(),
                        entry["revision"].as_str().unwrap_or_default().to_owned(),
                    );
                    !skipped.contains(&key)
                });
            }
        }
    }
    Ok(value)
}

/// 与启动打包共用同一套技能目录树校验，确保发现阶段与快照阶段口径一致。
pub(crate) fn validate_skill_tree(source: &Path) -> Result<()> {
    let canonical = source.canonicalize()?;
    walk_skill_tree(&canonical).map(|_| ())
}

fn walk_skill_tree(source: &Path) -> Result<Vec<(std::path::PathBuf, std::path::PathBuf)>> {
    ensure!(source.is_dir(), "deployment skill root must be a directory");
    let mut files = Vec::new();
    let mut pending = vec![source.to_path_buf()];
    while let Some(parent) = pending.pop() {
        for entry in std::fs::read_dir(&parent)? {
            let path = entry?.path();
            let resolved = path.canonicalize()?;
            ensure!(
                resolved.starts_with(source),
                "skill reference escapes its root"
            );
            if resolved.is_dir() {
                ensure!(
                    !path.symlink_metadata()?.file_type().is_symlink(),
                    "skill directory symlinks are unsupported"
                );
                pending.push(path);
            } else {
                ensure!(resolved.is_file(), "skill resources must be regular files");
                // 校验阶段同步确认文件可读，避免无读权限文件混入部署后拖垮打包。
                std::fs::File::open(&resolved)?;
                files.push((path.strip_prefix(source)?.to_path_buf(), resolved));
            }
        }
    }
    Ok(files)
}

fn snapshot_skill(source: &Path, directory: &Path) -> Result<std::path::PathBuf> {
    let entries =
        walk_skill_tree(source).map_err(|error| anyhow::Error::new(SkillSourceFailure(error)))?;
    let mut files = Vec::new();
    for (relative, resolved) in entries {
        let digest = storage::file_digest(&resolved)
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error)))?;
        let mode = resolved
            .metadata()
            .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?
            .permissions()
            .mode()
            & 0o111;
        files.push((relative, digest, mode));
    }
    files.sort();
    let digest = storage::digest(&serde_json::to_vec(&files)?);
    let target = directory.join("skills").join(digest);
    storage::private_dir(&target)?;
    for (relative, expected, executable) in files {
        let source = source.join(&relative);
        let destination = target.join(&relative);
        storage::private_dir(destination.parent().unwrap())?;
        if !destination.exists() {
            let bytes = std::fs::read(&source)
                .map_err(|error| anyhow::Error::new(SkillSourceFailure(error.into())))?;
            if storage::digest(&bytes) != expected {
                return Err(anyhow::Error::new(SkillSourceFailure(anyhow::anyhow!(
                    "skill changed during transfer"
                ))));
            }
            use std::io::Write;
            let mut file = storage::open_private(&destination, true)?;
            file.write_all(&bytes)?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600 | executable))?;
            file.sync_all()?;
            std::fs::File::open(destination.parent().unwrap())?.sync_all()?;
        }
        ensure!(
            storage::file_digest(&destination)? == expected,
            "invalid stored skill resource"
        );
    }
    std::fs::File::open(&target)?.sync_all()?;
    Ok(target)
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
}
