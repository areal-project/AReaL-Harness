//! 所有客户端沿 Host 的启动输入与资源物化器准备。显式外部配置和已有授权保持隔离。
use super::{Host, library_store, workbench_route, workbench_utility};
use crate::{
    LaunchInputs, ProjectRegistration, ProjectSource, SchedulePreparation, builtin_skills, launch,
    schedule_resources,
};
use anyhow::{Context, Result, ensure};
use areal_local_service::{LocalArgs, storage};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

pub(super) fn default_source(host: &Host) -> Result<String> {
    if let Some(id) = host.registry.native_owner()? {
        return Ok(id);
    }
    let sources = host.registry.power_sources()?;
    ensure!(sources.len() == 1, "GUI_SOURCE_PENDING");
    sources.into_keys().next().context("GUI_SOURCE_PENDING")
}
pub(super) fn directory(host: &Host, project: &str) -> PathBuf {
    host.home
        .join("projects")
        .join(storage::digest(project.as_bytes()))
}
fn local_directory(
    host: &Host,
    project: &ProjectRegistration,
    home: &Path,
    alias: &str,
) -> PathBuf {
    if matches!(project.source, ProjectSource::Cli) || host.home.join("workbench/native") == home {
        directory(host, &project.project_id)
    } else {
        home.join(alias)
    }
}

pub(super) fn resource_scope(
    host: &Host,
    project: &ProjectRegistration,
    home: &Path,
    alias: &str,
) -> String {
    if matches!(project.source, ProjectSource::Cli) || home == host.home.join("workbench/native") {
        storage::digest(project.project_id.as_bytes())
    } else {
        alias.into()
    }
}

fn launch_path(host: &Host, project: &ProjectRegistration) -> PathBuf {
    host.home
        .join("host/launch")
        .join(storage::digest(project.project_id.as_bytes()))
        .join("inputs.json")
}

pub(super) async fn initialize(
    host: &Host,
    source: &str,
    project: &ProjectRegistration,
) -> Result<()> {
    let gate = host.gate(&project.project_id)?;
    let _initial = gate.write().await;
    host.admission()?;
    let path = launch_path(host, project);
    if storage::read_optional::<LaunchInputs>(&path)?.is_some() {
        return Ok(());
    }
    let options = initial_options(host, source).await?;
    let inputs = prepare(host, source, project, &options).await?;
    ensure!(self::options(host, source)? == options, "RESYNC_REQUIRED");
    launch::write_initial(&host.home, project, &inputs)
}

pub(super) async fn missing_inputs(
    host: &Host,
    project: &ProjectRegistration,
) -> Result<LaunchInputs> {
    let source = if matches!(project.source, ProjectSource::Cli) {
        default_source(host)?
    } else {
        host.registry
            .credential_source(project)?
            .context("GUI_SOURCE_PENDING")?
    };
    let original = initial_options(host, &source).await?;
    let prepared = prepare(host, &source, project, &original).await?;
    ensure!(options(host, &source)? == original, "RESYNC_REQUIRED");
    Ok(prepared)
}

/// CLI 复用 GUI 登记也可能不带调度描述。只向本次已受理的启动补入同一来源的资源，
/// 保留调用方模型、权限和凭据，仍由启动交接或同指纹复用确认后提交。
pub(super) async fn recover_schedule_preparation(
    host: &Host,
    project: &ProjectRegistration,
    inputs: &mut LaunchInputs,
    stopped: bool,
    using_saved_inputs: bool,
) -> Result<()> {
    if matches!(project.source, ProjectSource::Cli) || host.registry.native_owner()?.is_some() {
        if !host.uses_shared_host_config(inputs)
            || inputs.options.history_only
            || !stopped
            || host.schedules.suppressed(&project.project_id)
            || host.schedules.import_blocked(&project.project_id)
        {
            return Ok(());
        }
        let source = default_source(host)?;
        let original = options(host, &source)?;
        let candidate = prepare(host, &source, project, &original).await?;
        ensure!(
            options(host, &source)? == original && !candidate.options.history_only,
            "RESYNC_REQUIRED"
        );
        host.admission()?;
        if inputs.deployment_path.is_none() && inputs.options.desktop_config.is_none() {
            inputs.schedule_preparation = candidate.schedule_preparation;
            inputs.deployment_path = candidate.deployment_path;
            inputs.options.desktop_config = inputs.deployment_path.clone();
        }
        if inputs.options.scratch.is_none() {
            inputs.options.scratch = candidate.options.scratch;
        }
        for (name, value) in candidate.environment {
            if areal_config::TLS_ENV_VARS.contains(&name.as_str())
                || areal_config::PROXY_ENV_VARS.contains(&name.as_str())
                || (name == "AREAL_HARNESS_TOOL_EXTENSIONS"
                    && !inputs.environment.contains_key(&name))
            {
                inputs.environment.insert(name, value);
            }
        }
        return Ok(());
    }
    let ProjectSource::Gui { profile, .. } = &project.source else {
        return Ok(());
    };
    let id = &project.project_id;
    if inputs.options.history_only
        || inputs.schedule_preparation.is_some()
        || host.schedules.suppressed(id)
        || host.schedules.import_blocked(id)
    {
        return Ok(());
    }
    let conflict = || {
        crate::wire::error(
            "configurationConflict",
            "GUI schedule preparation source differs",
        )
    };
    host.registry.assert_scheduling_available(project)?;
    let source = host
        .registry
        .credential_source(project)?
        .ok_or_else(conflict)?;
    let alias = workbench_route::backend_project_alias(host, &source, id)?;
    ensure!(
        host.registry.source_profile(&source)? == *profile
            && super::worktree_catalog::project(host, &source, &alias)? == *project
            && inputs.options.desktop_config == inputs.deployment_path,
        conflict()
    );
    let path = launch_path(host, project);
    let directory = path.parent().unwrap();
    let saved: Option<LaunchInputs> = storage::read_optional(&path)?;
    let previous = saved.as_ref().and_then(|v| v.deployment_path.as_ref());
    // 运行中服务只允许补全已有部署的描述，增加部署会改变服务指纹。
    if !stopped && previous.is_none() {
        return Ok(());
    }
    // 与没有任何启动输入的首次 GUI 激活不同，已有启动权限不能依赖 Main 及时上线。
    let Ok(original) = options(host, &source) else {
        return Ok(());
    };
    ensure!(
        workbench_utility::inputs(&original)?.homedir == inputs.homedir,
        conflict()
    );
    let (preparation, deployment) = if managed(host, &original)?
        && let Some(existing) = inputs.deployment_path.as_ref().or(previous)
    {
        // 已发布的托管部署可以包含当前种子没有的历史版本。只认领本项目原记录
        // 指向的完整快照，保留原 profile 和技能，不用当前扫描结果覆盖。
        let saved = saved.as_ref().ok_or_else(conflict)?;
        ensure!(
            previous == Some(existing)
                && saved.options.desktop_config.as_ref() == Some(existing)
                && saved.homedir == inputs.homedir
                && !saved.options.history_only
                && match &saved.schedule_preparation {
                    None => true,
                    Some(SchedulePreparation::Managed {
                        project_resource_scope,
                        ..
                    }) => project_resource_scope == &alias,
                    Some(SchedulePreparation::External { .. }) => false,
                }
                && existing.parent() == Some(directory),
            conflict()
        );
        launch::validate(saved, project)?;
        let value: Value = storage::read(existing)?;
        let digest = storage::digest(&serde_json::to_vec(&value)?);
        ensure!(
            (*existing == directory.join(format!("deployment-{digest}.json"))
                || *existing == directory.join(format!("deployment-resources-{digest}.json")))
                && value["skills"].as_array().is_some_and(|skills| skills
                    .iter()
                    .any(|skill| skill["id"] == builtin_skills::ID)),
            conflict()
        );
        let home = library_store::source_home(host, &source)?;
        let preparation = managed_preparation(&home, &alias, &original)?;
        let mut candidate = saved.clone();
        candidate.schedule_preparation = Some(preparation);
        launch::remote_profile(&candidate)?;
        let deployment = launch::snapshot_external_deployment(existing, directory)?;
        (candidate.schedule_preparation, deployment)
    } else {
        if let Some(existing) = inputs.deployment_path.as_ref().or(previous) {
            let external = original["desktopConfig"]
                .as_str()
                .map(Path::new)
                .ok_or_else(conflict)?;
            ensure!(
                external == existing
                    || (previous == Some(existing)
                        && existing.parent() == Some(directory)
                        && launch::matches_external_snapshot(external, existing, directory)?),
                conflict()
            );
        }
        let candidate = prepare(host, &source, project, &original).await?;
        host.admission()?;
        ensure!(
            !host.schedules.suppressed(id) && !host.schedules.import_blocked(id),
            "RESYNC_REQUIRED"
        );
        ensure!(!candidate.options.history_only, conflict());
        let deployment = candidate.deployment_path.ok_or_else(conflict)?;
        let snapshot = launch::snapshot_external_deployment(&deployment, directory)?;
        if let Some(existing) = inputs.deployment_path.as_ref().or(previous) {
            ensure!(*existing == deployment || *existing == snapshot, conflict());
        }
        (candidate.schedule_preparation, snapshot)
    };
    ensure!(stopped || previous == Some(&deployment), conflict());
    let mut recovered = inputs.clone();
    recovered.schedule_preparation = preparation;
    recovered.options.desktop_config = Some(deployment.clone());
    recovered.deployment_path = Some(deployment);
    if stopped && using_saved_inputs {
        refresh_saved_configuration(host, project, &mut recovered).await?;
    }
    host.admission()?;
    host.registry.assert_scheduling_available(project)?;
    ensure!(
        host.registry.credential_source(project)?.as_deref() == Some(source.as_str())
            && host.registry.source_profile(&source)? == *profile
            && options(host, &source)? == original
            && workbench_route::backend_project_alias(host, &source, id)? == alias
            && super::worktree_catalog::project(host, &source, &alias)? == *project
            && !host.schedules.suppressed(id)
            && !host.schedules.import_blocked(id),
        "RESYNC_REQUIRED"
    );
    *inputs = recovered;
    Ok(())
}

pub(super) fn options(host: &Host, source: &str) -> Result<Value> {
    if host.registry.native_owner()?.as_deref() == Some(source) {
        return Ok(
            json!({"home":host.home.join("workbench/native"),"configHome":host.home,"desktopProcesses":true}),
        );
    }
    host.schedules
        .connections
        .frontend_launch_options(source)
        .map(Ok)
        .unwrap_or_else(|| {
            host.gateway.workbench.restore_source(host)?;
            host.gateway.workbench.utility_options(source)
        })
}

async fn initial_options(host: &Host, source: &str) -> Result<Value> {
    if let Ok(options) = options(host, source) {
        return Ok(options);
    }
    let mut changes = host.changes.subscribe();
    // 来源可先于Main附件公开；首次启动等待同来源的配置事件，不扩大到其它后台。
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            host.admission()?;
            host.registry.source_profile(source)?;
            if let Ok(options) = options(host, source) {
                return Ok::<_, anyhow::Error>(options);
            }
            changes.changed().await.context("GUI_SOURCE_PENDING")?;
        }
    })
    .await
    .map_err(|_| crate::wire::error("GUI_SOURCE_PENDING", "原生启动配置尚未就绪"))?
}

pub(super) fn managed(host: &Host, options: &Value) -> Result<bool> {
    let Some(path) = options["desktopConfig"].as_str() else {
        return Ok(true);
    };
    let requested = Path::new(path);
    ensure!(requested.is_absolute(), "INVALID_PARAMS");
    // 过渡：到 0.2.0 删。旧 Main 传入包内路径时仍使用 Host 编译时资源。
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let source = requested == root.join("assets/desktop-profile.json")
        || root.parent().and_then(Path::parent).is_some_and(|repo| {
            requested == repo.join("clients/gui/packages/workbench/assets/desktop-profile.json")
        });
    let packaged = host
        .bin
        .join("../../app.asar")
        .canonicalize()
        .ok()
        .map(|path| path.join("node_modules/@areal/workbench/assets/desktop-profile.json"));
    Ok(source || packaged.as_deref() == Some(requested))
}

/// 工作树复制资源到自身路径；技能按内容寻址版本身份、钩子与证书按内容比较。
pub(super) fn same_inputs(left: &LaunchInputs, right: &LaunchInputs) -> Result<bool> {
    Ok(launch::inputs_identity(left)? == launch::inputs_identity(right)?)
}

/// 候选输入只写入不可变资源文件；运行中代际的 inputs.json 由既有重启回执提交。
pub(super) async fn refresh_inputs(
    host: &Host,
    project: &ProjectRegistration,
) -> Result<Option<LaunchInputs>> {
    let saved: Option<LaunchInputs> = storage::read_optional(&launch_path(host, project))?;
    if !matches!(project.source, ProjectSource::Gui { .. }) {
        // 复用 CLI 原请求的权限、工作目录和外部配置，只刷新由 Host 管理的共享资源。
        let Some(mut candidate) = saved else {
            return Ok(None);
        };
        if !matches!(project.source, ProjectSource::Cli)
            || !host.uses_shared_host_config(&candidate)
            || !matches!(
                candidate.schedule_preparation,
                Some(SchedulePreparation::Managed { .. })
            )
        {
            return Ok(None);
        }
        refresh_saved_configuration(host, project, &mut candidate).await?;
        let path =
            schedule_resources::materialize(&host.home, project, &candidate)?.deployment_path;
        candidate.options.desktop_config = Some(path.clone());
        candidate.deployment_path = Some(path);
        return Ok(Some(candidate));
    }
    if saved
        .as_ref()
        .is_some_and(|input| input.schedule_preparation.is_none())
    {
        return Ok(None);
    }
    let source = host
        .registry
        .credential_source(project)?
        .context("GUI_SOURCE_PENDING")?;
    let options = self::options(host, &source)?;
    let mut candidate = prepare(host, &source, project, &options).await?;
    if matches!(
        candidate.schedule_preparation,
        Some(SchedulePreparation::External { .. })
    ) && let Some(external) = &candidate.deployment_path
    {
        // 外部部署是用户输入；刷新与启动共用同一份私有快照格式。
        let snapshot = launch::snapshot_external_deployment(
            external,
            launch_path(host, project).parent().unwrap(),
        )?;
        candidate.options.desktop_config = Some(snapshot.clone());
        candidate.deployment_path = Some(snapshot);
    }
    if let Some(saved) = &saved {
        candidate.options.scratch = saved.options.scratch.clone();
        for name in saved
            .credential_names
            .iter()
            .filter(|name| name.starts_with("AREAL_CREDENTIAL_"))
        {
            if !candidate.credential_names.contains(name) {
                candidate.credential_names.push(name.clone());
            }
        }
    }
    // ensure_generation 会并入同来源的环境变量凭据名；候选输入保持同集合，避免无意义重启后误判 RESYNC_REQUIRED。
    let _ = host.gateway.workbench.project_environment_credentials(
        project,
        Some(&source),
        &mut candidate.credential_names,
    );
    ensure!(self::options(host, &source)? == options, "RESYNC_REQUIRED");
    ensure!(
        !candidate.options.history_only,
        "GUI execution configuration unavailable; history remains readable"
    );
    Ok(Some(candidate))
}

fn hooks(home: &Path, options: &Value) -> Result<Value> {
    let config = areal_config::load_service_config(&workbench_utility::inputs(options)?)?.0;
    let external = config.tool_extensions_file;
    let path = external
        .clone()
        .unwrap_or_else(|| home.join("tool-extensions.json"));
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path);
    let bytes = match file {
        Ok(file) => {
            ensure!(
                file.metadata()?.is_file(),
                "tool extensions must be a regular file"
            );
            let mut bytes = Vec::new();
            file.take(1024 * 1024 + 1).read_to_end(&mut bytes)?;
            ensure!(bytes.len() <= 1024 * 1024, "tool extensions exceed limit");
            bytes
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && external.is_none() => {
            storage::write_bytes(&path, b"{}")?;
            b"{}".to_vec()
        }
        Err(error) => return Err(error.into()),
    };
    let value: areal_engine::tools::ToolExtensions = serde_json::from_slice(&bytes)?;
    value.validate()?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn prepare_tool_extensions(
    home: &Path,
    directory: &Path,
    options: &Value,
    args: &mut LocalArgs,
    environment: &mut BTreeMap<String, String>,
) -> Result<()> {
    let hook_value = match hooks(home, options) {
        Ok(value) => value,
        Err(error) => {
            super::execution_preparation::trace_failure("gui.prepare.hooks", &error);
            args.history_only = true;
            eprintln!("Host GUI hook preparation unavailable; using history-only Core");
            json!({})
        }
    };
    let extensions = directory.join(format!(
        "tool-extensions-{}.json",
        storage::digest(&serde_json::to_vec(&hook_value)?)
    ));
    storage::write(&extensions, &hook_value)?;
    environment.insert(
        "AREAL_HARNESS_TOOL_EXTENSIONS".into(),
        extensions.to_string_lossy().into_owned(),
    );
    Ok(())
}

async fn network_environment(
    host: &Host,
    project: &ProjectRegistration,
    source: &str,
) -> Result<BTreeMap<String, String>> {
    let network = host.gateway.workbench.model_network(host, source).await?;
    crate::network::launch_environment(network, launch_path(host, project).parent().unwrap())
}

fn refresh_host_environment(
    environment: &mut BTreeMap<String, String>,
    host_vars: impl IntoIterator<Item = (String, String)>,
) {
    let host_env_key = |key: &str| {
        !areal_config::is_config_environment_name(key)
            && !areal_config::PROXY_ENV_VARS.contains(&key)
            && !areal_config::TLS_ENV_VARS.contains(&key)
            && launch::allowed_environment(key)
    };
    environment.retain(|key, _| !host_env_key(key));
    environment.extend(host_vars.into_iter().filter(|(key, _)| host_env_key(key)));
}

pub(super) async fn refresh_saved_configuration(
    host: &Host,
    project: &ProjectRegistration,
    inputs: &mut LaunchInputs,
) -> Result<()> {
    if inputs.schedule_preparation.is_none() {
        return Ok(());
    }
    let Some(source) = host
        .registry
        .shared_credential_source(project, host.uses_shared_host_config(inputs))?
    else {
        return Ok(());
    };
    let options = self::options(host, &source)?;
    let home = library_store::source_home(host, &source)?;
    let alias = workbench_route::backend_project_alias(host, &source, &project.project_id)?;
    let directory = local_directory(host, project, &home, &alias);
    storage::private_dir(&directory)?;
    // 唤醒已停止的存量 GUI 项目时同步刷新宿主非机密运行环境与 SSH_AUTH_SOCK，避免停留在旧会话或重启前的过期路径。
    refresh_host_environment(&mut inputs.environment, std::env::vars());
    prepare_tool_extensions(
        &home,
        &directory,
        &options,
        &mut inputs.options,
        &mut inputs.environment,
    )?;
    match network_environment(host, project, &source).await {
        Ok(network) => {
            // 当前网络配置可能已撤销旧证书，不能只覆盖仍存在的变量。
            inputs
                .environment
                .retain(|key, _| !areal_config::TLS_ENV_VARS.contains(&key.as_str()));
            inputs.environment.extend(network);
        }
        Err(_) => {
            inputs.options.history_only = true;
            eprintln!("Host GUI network preparation unavailable; using history-only Core");
        }
    }
    Ok(())
}

fn managed_preparation(home: &Path, alias: &str, options: &Value) -> Result<SchedulePreparation> {
    let builtin = builtin_profile()?;
    let profile = &builtin["profiles"][0];
    let default_profile = options
        .get("defaultProfile")
        .cloned()
        .unwrap_or_else(|| json!({"id":profile["id"],"revision":profile["revision"]}));
    Ok(SchedulePreparation::Managed {
        resource_state_path: home.join("resources.json"),
        user_managed_skills_root: home.join("resources/user/skills"),
        project_managed_skills_root: home.join("resources").join(alias).join("skills"),
        project_resource_scope: alias.to_owned(),
        default_profile,
    })
}

fn builtin_profile() -> Result<Value> {
    Ok(serde_json::from_str(include_str!(
        "../assets/desktop-profile.json"
    ))?)
}

async fn prepare(
    host: &Host,
    source: &str,
    project: &ProjectRegistration,
    options: &Value,
) -> Result<LaunchInputs> {
    let home = library_store::source_home(host, source)?;
    let alias = workbench_route::backend_project_alias(host, source, &project.project_id)?;
    let directory = local_directory(host, project, &home, &alias);
    storage::private_dir(&directory)?;
    let scratch = directory.join("scratch");
    storage::private_dir(&scratch)?;
    let config = workbench_utility::inputs(options)?;
    let mut environment: BTreeMap<String, String> = std::env::vars()
        .filter(|(key, _)| launch::allowed_environment(key))
        .collect();
    // 配置根沿 LaunchInputs 单独绑定，不能混入继承环境；秘密由 ensure_inner 注入。
    let config_home = options["configHome"]
        .as_str()
        .map(PathBuf::from)
        .or_else(|| {
            config
                .env
                .get(std::ffi::OsStr::new("AREAL_HARNESS_HOME"))
                .map(PathBuf::from)
        })
        .or_else(|| config.homedir.as_ref().map(|home| home.join(".areal")))
        .context("GUI configuration home missing")?;
    let mut args = LocalArgs {
        workspace: Some(project.workspace.clone()),
        data_dir: Some(project.data_dir.clone()),
        scratch: Some(scratch),
        config: config.config_file.clone(),
        allow_write: true,
        allow_network: false,
        allow_concurrent_writes: options["desktopProcesses"] == true,
        desktop_process_timeout_ms: (options["desktopProcesses"] == true).then_some(86400000),
        sandbox_profile: options["sandboxProfile"].as_str().map(str::to_owned),
        workgroup_policy: options["workgroupPolicy"].as_str().map(PathBuf::from),
        workgroup_toolchain: options["workgroupToolchain"].as_str().map(PathBuf::from),
        ..Default::default()
    };
    environment.retain(|key, _| {
        !areal_config::PROXY_ENV_VARS.contains(&key.as_str())
            && !areal_config::TLS_ENV_VARS.contains(&key.as_str())
    });
    match network_environment(host, project, source).await {
        Ok(network) => environment.extend(network),
        Err(error) => {
            super::execution_preparation::trace_failure("gui.prepare.network", &error);
            args.history_only = true;
            eprintln!("Host GUI network preparation unavailable; using history-only Core");
        }
    }
    prepare_tool_extensions(&home, &directory, options, &mut args, &mut environment)?;
    let is_managed = managed(host, options)?;
    let scope = resource_scope(host, project, &home, &alias);
    let preparation = if is_managed {
        managed_preparation(&home, &scope, options)?
    } else {
        SchedulePreparation::External {
            default_profile: options.get("defaultProfile").cloned(),
        }
    };
    let names = areal_config::load_service_config(&config)
        .ok()
        .map(|(config, _)| {
            config
                .model
                .api_key_env
                .into_iter()
                .chain(
                    config
                        .model_catalog
                        .into_iter()
                        .filter_map(|provider| provider.api_key_env),
                )
                .collect()
        })
        .unwrap_or_default();
    let mut inputs = LaunchInputs {
        workspace: project.workspace.clone(),
        cwd: project.workspace.clone(),
        config_home,
        homedir: config.homedir.clone(),
        config_path: config.config_file,
        deployment_path: None,
        schedule_preparation: Some(preparation),
        environment,
        credential_names: names,
        options: args,
    };
    let deployment = (|| -> Result<PathBuf> {
        if !is_managed {
            return options["desktopConfig"]
                .as_str()
                .map(PathBuf::from)
                .context("external deployment missing");
        }
        let builtin = builtin_skills::materialize(&home)?;
        let seed = home.join(format!("{scope}-desktop.json"));
        if !seed.try_exists()? {
            let mut value = builtin_profile()?;
            value["skills"] = json!([{"id":builtin_skills::ID,"revision":builtin.revision,"root":builtin.root,"metadata":{"name":builtin.metadata.name,"description":builtin.metadata.description}}]);
            storage::write(&seed, &value)?;
        }
        let saved: Option<LaunchInputs> = storage::read_optional(&launch_path(host, project))?;
        inputs.deployment_path = saved
            .filter(|input| {
                matches!(
                    input.schedule_preparation,
                    Some(SchedulePreparation::Managed { .. })
                )
            })
            .and_then(|input| input.deployment_path)
            .or(Some(seed));
        Ok(schedule_resources::materialize(&host.home, project, &inputs)?.deployment_path)
    })();
    match deployment {
        Ok(path) => {
            inputs.deployment_path = Some(path.clone());
            inputs.options.desktop_config = Some(path);
        }
        Err(error) => {
            super::execution_preparation::trace_failure("gui.prepare.resources", &error);
            inputs.options.history_only = true;
            inputs.deployment_path = None;
            eprintln!("Host GUI resource preparation unavailable; using history-only Core");
        }
    }
    launch::validate(&inputs, project)?;
    Ok(inputs)
}

#[cfg(test)]
mod tests {
    use super::refresh_host_environment;
    use std::collections::BTreeMap;

    #[test]
    fn refresh_host_environment_updates_runtime_and_ssh_vars_without_touching_config_or_network() {
        let mut env = BTreeMap::from([
            (
                "AREAL_HARNESS_TOOL_EXTENSIONS".to_string(),
                "/tmp/project/tool-extensions-abc.json".to_string(),
            ),
            ("AREAL_MANAGED_MODEL_PROXY".to_string(), "1".to_string()),
            (
                "HTTP_PROXY".to_string(),
                "http://127.0.0.1:7890".to_string(),
            ),
            (
                "SSL_CERT_FILE".to_string(),
                "/tmp/project/ca-123.pem".to_string(),
            ),
            (
                "SSH_AUTH_SOCK".to_string(),
                "/tmp/stale-pre-reboot-agent.sock".to_string(),
            ),
            (
                "CONDA_PREFIX".to_string(),
                "/tmp/removed-conda-env".to_string(),
            ),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
        ]);

        let live_host = vec![
            (
                "SSH_AUTH_SOCK".to_string(),
                "/tmp/fixture-live-ssh-agent.sock".to_string(),
            ),
            (
                "PYTHONPATH".to_string(),
                "/workspace/src:/workspace/lib".to_string(),
            ),
            ("USER".to_string(), "developer".to_string()),
            ("SHELL".to_string(), "/bin/sh".to_string()),
            (
                "PATH".to_string(),
                "/usr/local/bin:/usr/bin:/bin".to_string(),
            ),
            (
                "HTTP_PROXY".to_string(),
                "http://127.0.0.1:9999".to_string(),
            ),
            (
                "OPENAI_API_KEY".to_string(),
                "sk-never-persist-in-inputs".to_string(),
            ),
            (
                "GITHUB_TOKEN".to_string(),
                "ghp-never-persist-in-inputs".to_string(),
            ),
            (
                "AREAL_HARNESS_HOME".to_string(),
                "/tmp/host-home".to_string(),
            ),
        ];

        refresh_host_environment(&mut env, live_host);

        assert_eq!(
            env.get("SSH_AUTH_SOCK").map(String::as_str),
            Some("/tmp/fixture-live-ssh-agent.sock")
        );
        assert_eq!(
            env.get("PYTHONPATH").map(String::as_str),
            Some("/workspace/src:/workspace/lib")
        );
        assert_eq!(env.get("USER").map(String::as_str), Some("developer"));
        assert_eq!(env.get("SHELL").map(String::as_str), Some("/bin/sh"));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("/usr/local/bin:/usr/bin:/bin")
        );
        assert!(
            !env.contains_key("CONDA_PREFIX"),
            "removed runtime variables must be evicted on project wake-up"
        );
        assert_eq!(
            env.get("AREAL_HARNESS_TOOL_EXTENSIONS").map(String::as_str),
            Some("/tmp/project/tool-extensions-abc.json")
        );
        assert_eq!(
            env.get("HTTP_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7890"),
            "managed proxy settings remain owned by network_environment"
        );
        assert_eq!(
            env.get("SSL_CERT_FILE").map(String::as_str),
            Some("/tmp/project/ca-123.pem")
        );
        assert!(!env.contains_key("OPENAI_API_KEY"));
        assert!(!env.contains_key("GITHUB_TOKEN"));
        assert!(!env.contains_key("AREAL_HARNESS_HOME"));
    }
}
