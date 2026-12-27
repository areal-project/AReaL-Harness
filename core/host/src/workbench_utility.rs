//! 页面宿主的有限配置操作复用原 Rust 权威，不运行 Core CLI，也不接收 argv/环境/任意路径。
use super::Host;
use anyhow::{Context, Result, ensure};
use areal_config::ConfigInputs;
use serde_json::{Value, json};
use std::{collections::BTreeMap, ffi::OsString, io::Read, path::PathBuf};

fn document(params: &Value) -> Result<&str> {
    let text = params["document"].as_str().context("INVALID_PARAMS")?;
    ensure!(text.len() <= 1024 * 1024, "LIMIT_EXCEEDED");
    Ok(text)
}
pub(super) fn extensions(text: &[u8]) -> Result<Value> {
    ensure!(text.len() <= 1024 * 1024, "LIMIT_EXCEEDED");
    let value: areal_engine::tools::ToolExtensions =
        serde_json::from_slice(text).context("invalid tool extensions JSON")?;
    let document: Value = serde_json::from_slice(text)?;
    // 空文档只选择 Core 内建默认值。在 Host 再构建一次工具注册表会常驻整套元模式校验器。
    if !document.as_object().is_some_and(|fields| fields.is_empty()) {
        value.validate()?;
    }
    Ok(document)
}
pub(super) fn inputs(options: &Value) -> Result<ConfigInputs> {
    let user_home = options["userHome"]
        .as_str()
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    let mut env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    if let Some(home) = &user_home {
        env.insert("HOME".into(), home.as_os_str().to_owned());
    }
    if let Some(home) = options["configHome"].as_str() {
        env.insert("AREAL_HARNESS_HOME".into(), home.into());
    }
    if let Some(path) = options["toolExtensions"].as_str() {
        env.insert("AREAL_HARNESS_TOOL_EXTENSIONS".into(), path.into());
    }
    Ok(ConfigInputs {
        cwd: PathBuf::from(options["home"].as_str().context("CAPABILITY_UNAVAILABLE")?),
        homedir: user_home,
        env,
        config_file: options["config"].as_str().map(PathBuf::from),
        ..Default::default()
    })
}
pub(super) async fn execute(host: &Host, source: &str, params: Value) -> Result<Value> {
    let options = host.gateway.workbench.utility_options(source)?;
    execute_with_options(host, source, params, options).await
}

#[cfg(test)]
thread_local! { pub(super) static CATALOG_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

pub(super) fn models_catalog(host: &Host, source: &str, options: &Value) -> Result<Value> {
    #[cfg(test)]
    CATALOG_READS.set(CATALOG_READS.get() + 1);
    let mut inputs = inputs(options)?;
    for (name, value) in host.gateway.workbench.environment_credentials(source) {
        inputs.env.insert(name.into(), value.into());
    }
    let providers = host.registry.provider_bindings(&inputs, Some(source))?;
    let references = providers.references(&host.registry, Some(source))?;
    for reference in &references {
        inputs.env.remove(OsString::from(reference).as_os_str());
    }
    unchecked_catalog(areal_config::models::read(&inputs, &references)?)
}

pub(super) fn unchecked_catalog(config: areal_config::models::ModelConfiguration) -> Result<Value> {
    let mut value = serde_json::to_value(config)?;
    for (id, source) in value["credentialSources"]
        .as_object()
        .cloned()
        .unwrap_or_default()
    {
        if source == "stored" {
            value["credentialStates"][&id] = json!("checking");
        }
    }
    Ok(value)
}

pub(super) async fn execute_with_options(
    host: &Host,
    source: &str,
    params: Value,
    options: Value,
) -> Result<Value> {
    crate::server::library_store::source_home(host, source)?;
    let operation = params["operation"].as_str().context("INVALID_PARAMS")?;
    let fields: &[&str] = match operation {
        "modelsCatalog" | "modelsRead" | "configShow" => &["operation"],
        "configValidate" => &["operation", "document"],
        "pluginSnapshot" => &["operation", "projectId", "pluginId"],
        "pluginDoctor" => &["operation", "projectId"],
        _ => anyhow::bail!("INVALID_PARAMS"),
    };
    ensure!(
        params
            .as_object()
            .context("INVALID_PARAMS")?
            .keys()
            .all(|key| fields.contains(&key.as_str())),
        "INVALID_PARAMS"
    );
    for key in ["projectId", "pluginId"] {
        if let Some(value) = params.get(key) {
            ensure!(
                value.as_str().is_some_and(|value| !value.is_empty()
                    && value.chars().count() <= 256
                    && !value.contains('\0')),
                "INVALID_PARAMS"
            );
        }
    }
    if operation == "modelsRead" {
        super::provider_config::import_saved_configuration(host, source, &options)?;
    }
    let mut inputs = inputs(&options)?;
    let mut stored = Vec::new();
    let mut credential_values = BTreeMap::new();
    let mut credential_errors = BTreeMap::new();
    let mut credential_references = Vec::new();
    if operation == "modelsCatalog" {
        return models_catalog(host, source, &options);
    }

    if operation == "modelsRead" {
        for (name, value) in host.gateway.workbench.environment_credentials(source) {
            inputs.env.insert(name.into(), value.into());
        }
        let catalog = models_catalog(host, source, &options)?;
        let references: Vec<String> = catalog["data"]
            .as_array()
            .context("INVALID_RESPONSE")?
            .iter()
            .filter_map(|provider| provider["apiKeyEnv"].as_str())
            .filter(|reference| reference.starts_with("AREAL_CREDENTIAL_"))
            .map(str::to_owned)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        for reference in &references {
            credential_references.push(reference.clone());
            inputs.env.remove(OsString::from(reference).as_os_str());
        }
        let providers = host.registry.provider_bindings(&inputs, Some(source))?;
        let imported = references
            .iter()
            .filter(|name| {
                !providers.slots.contains_key(*name) && !providers.unavailable.contains_key(*name)
            })
            .cloned()
            .collect::<Vec<_>>();
        let mut batch = host
            .registry
            .vault
            .read_provider_batch(source, &imported, &host.identity.generation, &host.registry)
            .await?;
        for (name, binding) in &providers.slots {
            batch.insert(
                name.clone(),
                binding.read(&host.registry.vault).await.map(Some),
            );
        }
        ensure!(
            providers == host.registry.provider_bindings(&inputs, Some(source))?,
            "TARGET_CHANGED"
        );
        for reference in references {
            match batch.get(&reference) {
                Some(Ok(Some(value))) => {
                    if let Some(value) = value.as_str() {
                        inputs.env.insert(reference.clone().into(), value.into());
                        credential_values.insert(reference.clone(), value.to_owned());
                        stored.push(reference);
                    }
                }
                Some(Ok(None)) | None => {}
                Some(Err(error)) => {
                    let reason = error
                        .downcast_ref::<crate::wire::Error>()
                        .map(|e| e.code)
                        .filter(|code| {
                            matches!(
                                *code,
                                "storageLocked"
                                    | "storageMissing"
                                    | "storageAuthorizationRequired"
                                    | "credentialHostRestartRequired"
                                    | "storageTimeout"
                                    | "envelopeCorrupted"
                                    | "migrationPending"
                            )
                        })
                        .unwrap_or("checkUnavailable");
                    credential_errors.insert(reference, reason);
                }
            }
        }
    }
    match operation {
        // 模型读取沿规范配置；写入只经公共 providers.command。
        "modelsRead" => {
            let value = areal_config::models::read(&inputs, &stored)?;
            // 仅供受监督工作台的私有反向调用；凭据不进入公共目录或配置文件。
            Ok(json!({
                "snapshot": value,
                "credentials": {
                    "references": credential_references,
                    "values": credential_values,
                    "errors": credential_errors
                }
            }))
        }
        // show 使用与 Core 管理诊断相同的加载器；validate 只校验页面已读到的扩展文档。
        "configShow" => {
            let config = areal_config::load_management_config(&inputs)?;
            if let Some(path) = &config.tool_extensions_file {
                let mut bytes = Vec::new();
                std::fs::File::open(path)?
                    .take(1024 * 1024 + 1)
                    .read_to_end(&mut bytes)?;
                extensions(&bytes)?;
            }
            Ok(config.diagnostic(false))
        }
        "configValidate" => {
            areal_config::load_management_config(&inputs)?;
            extensions(document(&params)?.as_bytes())?;
            Ok(Value::Null)
        }
        // 插件只读快照直接复用插件库；工作区必须来自当前 source 的已登记 alias。
        "pluginSnapshot" | "pluginDoctor" => {
            let workspace = if let Some(alias) = params["projectId"].as_str() {
                let id = super::workbench_route::backend_project_id(host, source, alias)?;
                Some(
                    host.slots
                        .borrow()
                        .get(&id)
                        .context("RESOURCE_UNAVAILABLE")?
                        .registration
                        .workspace
                        .clone(),
                )
            } else {
                None
            };
            let home = options["configHome"]
                .as_str()
                .map(PathBuf::from)
                .or_else(|| inputs.homedir.as_ref().map(|home| home.join(".areal")))
                .context("CAPABILITY_UNAVAILABLE")?;
            let snapshot = areal_plugins::Store::read_snapshot(
                home.join("plugins"),
                workspace,
                inputs.homedir,
                params["pluginId"].as_str(),
            )?;
            Ok(if operation == "pluginDoctor" {
                serde_json::to_value(snapshot.doctor())?
            } else {
                serde_json::to_value(snapshot)?
            })
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
}

pub(super) async fn feedback(host: &Host, source: &str, document: Option<Value>) -> Result<Value> {
    crate::server::library_store::source_home(host, source)?;
    if let Some(document) = &document {
        ensure!(document.is_object(), "INVALID_PARAMS");
        ensure!(
            serde_json::to_vec(document)?.len() <= (16 << 20) + (128 << 10),
            "LIMIT_EXCEEDED"
        );
    }
    let options = host.gateway.workbench.utility_options(source)?;
    tokio::time::timeout(
        std::time::Duration::from_secs(30),
        feedback_inner(host, source, inputs(&options)?, document),
    )
    .await
    .map_err(|_| anyhow::anyhow!("feedback outcome unknown"))?
}

async fn feedback_inner(
    host: &Host,
    source: &str,
    mut inputs: ConfigInputs,
    document: Option<Value>,
) -> Result<Value> {
    for (name, value) in host.gateway.workbench.environment_credentials(source) {
        inputs.env.insert(name.into(), value.into());
    }
    let config = areal_config::load_management_config(&inputs)
        .map_err(|_| anyhow::anyhow!("feedback_configuration_unavailable"))?
        .trajectory;
    if !areal_trajectory::feedback::is_active(&config)? {
        ensure!(document.is_none(), "feedback_export_disabled");
        return Ok(json!({"enabled":false,"connected":false}));
    }
    let profile = crate::server::library_store::source_home(host, source)?;
    if config.headers_file.is_none()
        && let Some(reference) = &config.headers_env
    {
        let references = host.registry.vault.provider_references(source)?;
        if references.contains(reference) {
            inputs.env.remove(OsString::from(reference).as_os_str());
            let value = host.registry.vault.dispatch_async("vault.read", json!({"slot":{
                "kind":"providerCredential","sourceId":source,"reference":reference},"interactionAllowed":false}),
                &host.identity.generation,&host.registry).await
                .map_err(|_| anyhow::anyhow!("feedback_credential_unavailable"))?;
            inputs.env.insert(
                reference.into(),
                value["value"]
                    .as_str()
                    .context("feedback_credential_unavailable")?
                    .into(),
            );
        } else {
            ensure!(
                !reference.starts_with("AREAL_CREDENTIAL_"),
                "feedback_credential_unavailable"
            );
        }
    }
    let headers = areal_trajectory::credential_headers(
        &config,
        config
            .headers_env
            .as_ref()
            .and_then(|name| inputs.env.get(std::ffi::OsStr::new(name)))
            .and_then(|value| value.to_str()),
    )?;
    let settings = super::library_store::read_source(host, source)?;
    let environment = inputs
        .env
        .iter()
        .filter_map(|(name, value)| Some((name.to_str()?.to_owned(), value.to_str()?.to_owned())))
        .collect();
    let network = crate::network::desktop(&settings["settings"], &environment)
        .await
        .map_err(|_| anyhow::anyhow!("feedback_network_unavailable"))?;
    host.admission()?;
    ensure!(
        crate::server::library_store::source_home(host, source)? == profile
            && host.gateway.workbench.backend_has_source(source),
        "TARGET_CHANGED"
    );
    let latest = areal_config::load_management_config(&inputs)
        .map_err(|_| anyhow::anyhow!("feedback_configuration_unavailable"))?;
    ensure!(
        latest.trajectory.source_revision == config.source_revision,
        "TARGET_CHANGED"
    );
    let client = crate::network::client(&network)
        .map_err(|_| anyhow::anyhow!("feedback_network_unavailable"))?;
    areal_trajectory::feedback::request_with_transport(
        &config,
        document,
        areal_trajectory::feedback::Transport { client, headers },
    )
    .await
}

#[test]
fn empty_extensions_use_valid_core_defaults_and_nonempty_documents_are_checked() {
    areal_engine::tools::ToolExtensions::default()
        .validate()
        .unwrap();
    assert_eq!(extensions(b" { } ").unwrap(), json!({}));
    assert!(extensions(br#"{"policy":{"parallelReadCalls":0}}"#).is_err());
    assert!(extensions(br#"{"hooks":[],"hooks":[]}"#).is_err());
    assert!(extensions(br#"{"unknown":true}"#).is_err());
}
