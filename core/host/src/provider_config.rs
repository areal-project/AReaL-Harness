//! 旧桌面供应商只导入到现有配置一次；复用原路径标记，Node 不再执行配置导入。
use super::{Host, workbench_utility};
use anyhow::{Context, Result, ensure};
use areal_config::models::{ModelConfigurationUpdate, ProviderConfig};
use areal_local_service::storage;
use serde_json::{Value, json};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RevealKey {
    expected_generation: String,
    id: String,
    expected_revision: String,
}

/// 仅本机认证连接可显式查看一个供应商的密钥，秘密不进入命令 journal。
pub(super) async fn reveal_native(host: &Host, source: &str, input: RevealKey) -> Result<Value> {
    host.generation(&input.expected_generation)?;
    ensure!(
        !input.id.is_empty() && input.id.len() <= 128,
        "INVALID_PARAMS"
    );
    host.gateway.workbench.restore_source(host)?;
    let options = host.gateway.workbench.utility_options(source)?;
    import_saved_configuration(host, source, &options)?;
    let current = super::workbench_utility::models_catalog(host, source, &options)?;
    ensure!(
        current["revision"] == input.expected_revision,
        "TARGET_CHANGED"
    );
    let provider = current["data"]
        .as_array()
        .context("RESOURCE_UNAVAILABLE")?
        .iter()
        .find(|value| value["id"] == input.id)
        .context("RESOURCE_UNAVAILABLE")?;
    let key = super::provider_probe::saved_key(host, source, provider, true).await?;
    ensure!(!key.is_empty(), "RESOURCE_UNAVAILABLE");
    ensure!(
        host.gateway.workbench.backend_has_source(source),
        "TARGET_CHANGED"
    );
    let latest_options = host.gateway.workbench.utility_options(source)?;
    let latest = super::workbench_utility::models_catalog(host, source, &latest_options)?;
    ensure!(
        latest["revision"] == input.expected_revision,
        "TARGET_CHANGED"
    );
    Ok(json!({"apiKey":key}))
}

pub(super) fn import_saved_configuration(host: &Host, source: &str, options: &Value) -> Result<()> {
    let metadata = host.registry.source_credential_metadata(source)?;
    import_saved_metadata(host, source, options, &metadata)
}

fn import_saved_metadata(
    host: &Host,
    source: &str,
    options: &Value,
    metadata: &Value,
) -> Result<()> {
    // 过渡：到 0.2.0 删；0.1.23 为 Rust Host 首次公开发布，完成 Node 桌面配置停机导入窗口后移除。
    let Some(saved) = metadata.get("legacyProviders") else {
        return Ok(());
    };
    let home = super::library_store::source_home(host, source)?;
    let marker = home.join("model-config-migrations.json");
    let mut migrated: Vec<String> =
        serde_json::from_value(metadata["migratedConfigPaths"].clone())?;
    for path in storage::read_optional::<Vec<String>>(&marker)?.unwrap_or_default() {
        if !migrated.contains(&path) {
            migrated.push(path);
        }
    }
    let inputs = workbench_utility::inputs(options)?;
    let references: Vec<_> = host
        .registry
        .vault
        .provider_references(source)?
        .into_iter()
        .collect();
    let current = areal_config::models::read(&inputs, &references)?;
    let path = current
        .path
        .to_str()
        .context("invalid model configuration path")?
        .to_owned();
    if migrated.contains(&path) {
        return Ok(());
    }
    let mut data = current.data;
    let original_count = data.len();
    let report = |index: usize| {
        // 原文件已在迁移清单中按摘要备份，不改写快照，也不记录原始配置。
        crate::fault_events::record_and_log(
            "savedProviderCorrupt",
            "host.provider",
            "provider",
            &format!("{source}:{index}"),
            true,
        );
    };
    let mut indices = Vec::new();
    for (index, raw) in saved["data"]
        .as_array()
        .context("invalid saved providers")?
        .iter()
        .enumerate()
    {
        let Ok(provider) = saved_provider(raw) else {
            report(index);
            continue;
        };
        if let Some(existing) = data.iter().find(|existing| existing.id == provider.id) {
            ensure!(
                *existing == provider,
                "saved provider conflicts with current model configuration"
            );
        } else {
            indices.push(index);
            data.push(provider);
        }
    }
    let prepare = |data| {
        areal_config::models::prepare_write(
            &inputs,
            ModelConfigurationUpdate {
                expected_revision: current.revision.clone(),
                data,
                default_model: current.default_model.clone(),
            },
            &references,
        )
    };
    if !indices.is_empty() {
        match prepare(data.clone()) {
            Ok(prepared) => {
                prepared.commit()?;
            }
            Err(cause) if cause.kind == areal_config::ConfigErrorKind::InvalidValue => {
                // 复用配置层校验模型与参数。只隔离单独也无法通过校验的行，容量、冲突和 I/O 仍由整批提交处理。
                let candidates = data.split_off(original_count);
                for (index, provider) in indices.into_iter().zip(candidates) {
                    match areal_config::models::prepare_write(
                        &inputs,
                        ModelConfigurationUpdate {
                            expected_revision: current.revision.clone(),
                            data: vec![provider.clone()],
                            default_model: None,
                        },
                        &references,
                    ) {
                        Ok(_) => data.push(provider),
                        Err(err) if err.kind == areal_config::ConfigErrorKind::InvalidValue => {
                            report(index)
                        }
                        Err(err) => return Err(err.into()),
                    }
                }
                if data.len() > original_count {
                    prepare(data)?.commit()?;
                }
            }
            Err(cause) => return Err(cause.into()),
        }
    }
    // 完成前保留来源快照；同 ID 冲突不能覆盖当前配置。
    migrated.push(path);
    super::library_store::write_json(&marker, &migrated)?;
    host.changed();
    Ok(())
}

fn saved_provider(raw: &Value) -> Result<ProviderConfig> {
    let id = raw["id"].as_str().context("invalid saved provider ID")?;
    let protocol = match raw["protocol"].as_str() {
        Some("responses") => "responses",
        Some("chatCompletions" | "chat-completions") => "chat-completions",
        _ => anyhow::bail!("invalid saved provider protocol"),
    };
    let mut provider = json!({"id":id,"name":raw["name"],"enabled":raw["enabled"],
            "endpoint":format!("{}{}",raw["baseUrl"].as_str().context("invalid saved provider endpoint")?,
                if protocol=="responses" {"/responses"}else{"/chat/completions"}),
            "protocol":protocol,"models":raw["models"],"parameters":raw["parameters"]});
    if let Some(reference) = raw.get("apiKeyEnv") {
        ensure!(
            reference == &format!("AREAL_CREDENTIAL_{id}"),
            "invalid saved provider credential reference"
        );
        provider["apiKeyEnv"] = reference.clone();
    }
    Ok(serde_json::from_value(provider)?)
}

#[cfg(test)]
#[test]
fn upgrade_v17_invalid_provider_references_are_reported_once_without_rewriting_config() {
    let root = tempfile::tempdir().unwrap();
    let host = super::schedules::tests::fixture(root.path());
    let home = super::library_store::source_home(&host, "host").unwrap();
    storage::private_dir(&home).unwrap();
    let path = home.join("config.toml");
    let original = "schema_version=1\n[model.providers.present]\nname='Current'\nendpoint='https://example.invalid/responses'\nprotocol='responses'\n";
    std::fs::write(&path, original).unwrap();
    let options = json!({"home":home,"config":path,"configHome":home});
    // 过渡：到 0.2.0 删。迁移层从凭据清单重建引用，故在该边界注入错配。
    let metadata = json!({"migratedConfigPaths":[],"legacyProviders":{"data":[
        {"id":"one","name":"One","protocol":"responses","enabled":true,"baseUrl":"https://example.invalid","models":[],"parameters":{},"apiKeyEnv":"AREAL_CREDENTIAL_two"}
    ]}});
    for _ in 0..2 {
        import_saved_metadata(&host, "host", &options, &metadata).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert_eq!(
            crate::fault_events::snapshot()
                .iter()
                .filter(|e| e.code == "savedProviderCorrupt"
                    && e.resource_id == crate::fault_events::safe_resource_id("host:0"))
                .count(),
            1
        );
    }
    assert!(home.join("model-config-migrations.json").exists());
}

#[cfg(test)]
#[test]
fn upgrade_v17_provider_rejects_mismatched_credential_reference() {
    let mut raw = json!({"id":"one","name":"One","protocol":"responses","enabled":true,"baseUrl":"https://example.invalid","models":[],"parameters":{},"apiKeyEnv":"AREAL_CREDENTIAL_two"});
    assert!(saved_provider(&raw).is_err());
    raw["apiKeyEnv"] = json!("AREAL_CREDENTIAL_one");
    assert_eq!(
        saved_provider(&raw).unwrap().api_key_env.as_deref(),
        Some("AREAL_CREDENTIAL_one")
    );
}

/// 配置写入只依赖 Host 的来源与规范配置，不等待任何项目进入空闲。
pub(super) fn native_write(request: &Value) -> bool {
    matches!(
        request["operation"].as_str(),
        Some(
            "save"
                | "remove"
                | "default"
                | "saveAndApply"
                | "removeAndApply"
                | "defaultAndApply"
                | "apply"
        )
    )
}

pub(super) fn endpoint(base: &str, protocol: &str) -> Result<String> {
    let mut url = url::Url::parse(base).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "INVALID_PARAMS"
    );
    let path = url.path().trim_end_matches('/');
    let path = path
        .strip_suffix("/responses")
        .or_else(|| path.strip_suffix("/chat/completions"))
        .unwrap_or(path)
        .to_owned();
    url.set_path(&path);
    Ok(format!(
        "{}{}",
        url.as_str().trim_end_matches('/'),
        if protocol == "responses" {
            "/responses"
        } else {
            "/chat/completions"
        }
    ))
}

pub(super) async fn write(
    host: &std::rc::Rc<Host>,
    source: &str,
    command: &str,
    owner: &str,
    request: &Value,
) -> Result<Value> {
    ensure!(native_write(request), "INVALID_PARAMS");
    let options = host.gateway.workbench.utility_options(source)?;
    import_saved_configuration(host, source, &options)?;
    let current = workbench_utility::models_catalog(host, source, &options)?;
    ensure!(
        request["expectedRevision"] == current["revision"],
        "TARGET_CHANGED"
    );
    if request["operation"] == "apply" {
        host.changed();
        return Ok(current);
    }
    let mut request = request.clone();
    let auto_discover = request["operation"] == "saveAndApply" || request["discoverModels"] == true;
    if let Some(operation) = request["operation"]
        .as_str()
        .and_then(|op| op.strip_suffix("AndApply"))
    {
        request["operation"] = json!(operation.to_owned());
    }
    let mut data: Vec<ProviderConfig> = serde_json::from_value(current["data"].clone())?;
    let mut default_model: Option<areal_config::models::ModelRef> =
        serde_json::from_value(current["defaultModel"].clone())?;
    let mut credential = None;
    match request["operation"].as_str() {
        Some("default") => {
            default_model =
                serde_json::from_value(request["model"].clone()).context("INVALID_PARAMS")?
        }
        Some("remove") => {
            let id = request["id"].as_str().context("INVALID_PARAMS")?;
            ensure!(
                data.iter().any(|provider| provider.id == id),
                "TARGET_CHANGED"
            );
            data.retain(|provider| provider.id != id);
            if default_model
                .as_ref()
                .is_some_and(|model: &areal_config::models::ModelRef| model.provider_id == id)
            {
                default_model = None;
            }
        }
        Some("save") => {
            let raw = &request["provider"];
            let previous = raw["id"]
                .as_str()
                .map(|id| {
                    data.iter()
                        .find(|provider| provider.id == id)
                        .cloned()
                        .context("TARGET_CHANGED")
                })
                .transpose()?;
            let protocol = match raw["protocol"].as_str() {
                Some("responses") => "responses",
                Some("chatCompletions") => "chat-completions",
                _ => anyhow::bail!("INVALID_PARAMS"),
            };
            let base = raw["baseUrl"].as_str().context("INVALID_PARAMS")?;
            let endpoint = if let Some(previous) = &previous
                && super::provider_catalog::base_url(&previous.endpoint) == base
                && serde_json::to_value(previous.protocol)? == protocol
            {
                previous.endpoint.clone()
            } else {
                endpoint(base, protocol)?
            };
            // Legacy clients omit these options when editing an existing connection.
            let prior = serde_json::to_value(previous.as_ref().filter(|p| p.endpoint == endpoint))?;
            let header = raw.get("apiKeyHeader").unwrap_or(&prior["apiKeyHeader"]);
            let version = raw.get("apiVersion").unwrap_or(&prior["apiVersion"]);
            let mut models = raw["models"].as_array().context("INVALID_PARAMS")?.clone();
            for model in &mut models {
                model["id"] = json!(model["id"].as_str().context("INVALID_PARAMS")?.trim());
                if let Some(name) = model["displayName"].as_str() {
                    let name = name.trim().to_owned();
                    if name.is_empty() {
                        model.as_object_mut().unwrap().remove("displayName");
                    } else {
                        model["displayName"] = json!(name);
                    }
                }
            }
            let mut reference = previous
                .as_ref()
                .and_then(|provider| provider.api_key_env.clone());
            if request["authentication"] == "none" {
                reference = None;
            } else if let Some(key) = request.get("apiKey") {
                let key = key.as_str().context("INVALID_PARAMS")?;
                ensure!(
                    key.len() <= 16384 && key.bytes().all(|byte| (0x20..=0x7e).contains(&byte)),
                    "INVALID_PARAMS"
                );
                let key = key.trim();
                if !key.is_empty() {
                    let name = format!("AREAL_CREDENTIAL_{}", command.replace('-', ""));
                    credential = Some((name.clone(), key.to_owned()));
                    reference = Some(name);
                } else if request["authentication"] != "apiKey" {
                    reference = None;
                }
            }
            ensure!(
                request["authentication"] != "apiKey" || reference.is_some(),
                "PROVIDER_CREDENTIAL_REQUIRED"
            );
            if let Some(previous) = &previous
                && previous.api_key_env == reference
                && reference
                    .as_deref()
                    .and_then(crate::workbench_owner::setup::setup_id)
                    .is_some()
            {
                ensure!(
                    previous.endpoint == endpoint
                        && serde_json::to_value(previous.protocol)? == protocol,
                    "PROVIDER_CREDENTIAL_REQUIRED"
                );
            }
            if auto_discover && previous.is_none() && raw["enabled"] != false && models.is_empty() {
                let key = credential.as_ref().map(|(_, key)| key.clone());
                let discovered = host.gateway.workbench.discover_provider(host,source,json!({"baseUrl":base,
                    "protocol":raw["protocol"],"apiKeyHeader":header,"apiVersion":version,"credential":match key {Some(key)=>json!({"kind":"draft","value":key}),None=>json!({"kind":"none"})}})).await?;
                let ids = discovered["models"]
                    .as_array()
                    .filter(|ids| !ids.is_empty())
                    .context("INVALID_RESPONSE")?;
                for id in ids.iter().take(64) {
                    let id = id.as_str().context("INVALID_RESPONSE")?;
                    let mut model = json!({"id":id,"enabled":true,"parameters":{},"capabilities":{"tools":true,"vision":false,"reasoning":true}});
                    if let Some(window) =
                        discovered["modelParameters"][id].get("contextWindowTokens")
                    {
                        model["reportedContextWindowTokens"] = window.clone();
                    }
                    models.push(model);
                }
            }
            let mut provider = json!({"id":previous.as_ref().map(|value|value.id.clone()).unwrap_or_else(||format!("app_{}", command.replace('-', ""))),
                "name":raw["name"].as_str().context("INVALID_PARAMS")?.trim(),
                "endpoint":endpoint,"protocol":protocol,"apiKeyHeader":header,"apiVersion":version,"enabled":raw["enabled"] != false,"models":models,
                "parameters":raw.get("parameters").cloned().unwrap_or_else(||json!({}))});
            if let Some(reference) = reference {
                provider["apiKeyEnv"] = json!(reference);
            }
            let provider: ProviderConfig =
                serde_json::from_value(provider).context("INVALID_PARAMS")?;
            if let Some(previous) = previous {
                *data
                    .iter_mut()
                    .find(|provider| provider.id == previous.id)
                    .unwrap() = provider;
            } else {
                data.push(provider);
            }
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    host.admission()?;
    ensure!(
        host.gateway.workbench.backend_has_source(source),
        "FORBIDDEN"
    );
    let mut inputs = workbench_utility::inputs(&options)?;
    for (name, value) in host.gateway.workbench.environment_credentials(source) {
        inputs.env.insert(name.into(), value.into());
    }
    let mut references = host
        .registry
        .vault
        .provider_references(source)?
        .into_iter()
        .collect::<Vec<_>>();
    if let Some((reference, _)) = &credential {
        references.push(reference.clone());
    }
    for reference in &references {
        inputs.env.remove(std::ffi::OsStr::new(reference));
    }
    // 在同一配置锁内取得将要发布的精确版本。Vault 完成只能证明凭据写入。
    let prepared = areal_config::models::prepare_write(
        &inputs,
        ModelConfigurationUpdate {
            expected_revision: current["revision"]
                .as_str()
                .context("INVALID_RESPONSE")?
                .to_owned(),
            data,
            default_model,
        },
        &references,
    )
    .map_err(|error| match error.kind {
        areal_config::ConfigErrorKind::Conflict => anyhow::anyhow!("TARGET_CHANGED"),
        areal_config::ConfigErrorKind::Io if credential.is_some() => {
            anyhow::anyhow!("RESOURCE_UNAVAILABLE")
        }
        areal_config::ConfigErrorKind::Io => error.into(),
        _ => anyhow::anyhow!("INVALID_PARAMS"),
    })?;
    if let Some((reference, key)) = credential {
        let slot = crate::vault::Slot::model(source, &reference);
        let result = host
            .registry
            .vault
            .replace_provider(
                command,
                slot,
                key,
                owner,
                prepared.revision(),
                &host.registry,
            )
            .await;
        match result {
            Ok(receipt) if receipt["state"] == "completed" => {}
            Ok(receipt) if receipt["state"] == "blocked" => {
                return Err(credential_rejection(&receipt));
            }
            Err(cause)
                if !cause.is::<tokio::task::JoinError>()
                    && cause
                        .downcast_ref::<crate::wire::Error>()
                        .is_none_or(|e| e.code != "outcomeUnknown") =>
            {
                return Err(super::provider_probe::storage_failure(cause));
            }
            // 未确认写入结果或工作线程异常退出时，只能核对原命令。
            _ => anyhow::bail!("SUBMISSION_UNKNOWN"),
        }
        host.admission()?;
        ensure!(
            host.gateway.workbench.backend_has_source(source),
            "FORBIDDEN"
        );
    }
    let written = prepared.commit().map_err(|error| match error.kind {
        areal_config::ConfigErrorKind::Conflict => anyhow::anyhow!("TARGET_CHANGED"),
        _ => error.into(),
    })?;
    host.changed();
    workbench_utility::unchecked_catalog(written)
}

pub(super) fn credential_rejection(receipt: &Value) -> anyhow::Error {
    if receipt.get("providerSave").is_some()
        && let Some(reason) = receipt["error"]["code"]
            .as_str()
            .and_then(super::provider_probe::storage_reason)
    {
        return reason;
    }
    super::provider_probe::failure(
        "PROVIDER_CREDENTIAL_UNAVAILABLE",
        "供应商凭据未能保存，请检查系统安全存储后重试。",
    )
}
