//! 文件更新先完整校验并持久化模型版本；失败时保留当前配置。
use anyhow::{Result, ensure};
use areal_config::{ConfigInputs, ModelProtocolConfig, ResolvedCoreConfig, SelectedModelConfig};
use areal_engine::{
    Engine,
    model::{
        CredentialUnavailableModel, HttpModel, Model, ModelOptions, ModelProtocol,
        UnconfiguredModel,
    },
};
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, sync::Arc};

pub fn model(
    config: &SelectedModelConfig,
    inputs: &ConfigInputs,
    data: &Path,
    allow_missing_credential: bool,
) -> Result<Arc<dyn Model>> {
    if config.name.is_empty() || config.endpoint.is_empty() {
        return Ok(Arc::new(UnconfiguredModel));
    }
    let credential = match config.credential(inputs) {
        Ok(credential) => credential,
        Err(error)
            if allow_missing_credential
                && error.kind == areal_config::ConfigErrorKind::MissingValue =>
        {
            return Ok(Arc::new(CredentialUnavailableModel {
                name: config.name.clone(),
                provider: config.provider.clone(),
                credential_env: config
                    .api_key_env
                    .clone()
                    .expect("missing credential requires a reference"),
            }));
        }
        Err(error) => return Err(error.into()),
    };
    let transport = config.transport_headers(&inputs.env);
    Ok(Arc::new(
        HttpModel::with_protocol(
            config.endpoint.clone(),
            config.name.clone(),
            credential,
            match config.protocol {
                ModelProtocolConfig::ChatCompletions => ModelProtocol::ChatCompletions,
                ModelProtocolConfig::Responses => ModelProtocol::Responses,
            },
        )?
        .with_provider_api(config.api_key_header, config.api_version.as_deref())?
        .with_presentation_provider(config.provider.clone())
        .with_audit_directory(data.join("model-requests"))
        .with_options(ModelOptions {
            capabilities: config.capabilities.as_ref().map(super::model_capabilities),
            context_window: super::model_context_window(config),
            context_window_tokens: config.context_window_tokens,
            responses_websocket: config.responses_websocket,
            responses_prompt_cache: config.responses_prompt_cache,
            chat_prompt_cache: config.chat_prompt_cache,
            session_id: transport.session_id,
            session_id_header: transport.session_id_header,
            extra_headers: transport.headers,
            reasoning_effort: config.reasoning_effort.clone(),
            service_tier: config.service_tier.clone(),
            summary_reasoning_effort: config.summary_reasoning_effort.clone(),
            summary_max_output_tokens: config.summary_max_output_tokens,
            summary_preserve_prefix: config.summary_preserve_prefix,
            summary_quoted_retry: config.summary_quoted_retry,
            history_thinking: config.history_thinking,
            reasoning_summary: config.reasoning_summary.clone(),
            max_output_tokens: config.max_output_tokens,
            max_request_bytes: config.max_request_bytes,
            max_retries: config.max_retries,
            temperature: config.temperature,
            top_p: config.top_p,
            top_k: config.top_k,
            min_p: config.min_p,
            presence_penalty: config.presence_penalty,
            repetition_penalty: config.repetition_penalty,
        })?,
    ))
}

pub(super) fn parameters(config: &SelectedModelConfig) -> areal_protocol::desktop::ModelParameters {
    areal_protocol::desktop::ModelParameters {
        context_window_tokens: config.context_window_tokens,
        temperature: config.temperature,
        max_output_tokens: config.max_output_tokens,
        reasoning_effort: config.reasoning_effort.clone(),
        service_tier: config.service_tier.clone(),
        reasoning_summary: config.reasoning_summary.clone(),
    }
}

pub(super) fn deployment(config: &ResolvedCoreConfig) -> Value {
    let mut value = config.diagnostic(false);
    value.as_object_mut().unwrap().remove("model");
    // 默认配置首次落盘不改变来源路径；真实非模型配置仍必须通过部署校验。
    if config.config_file.is_none() {
        value["config_file"] = serde_json::json!(config.home.join("config.toml"));
    }
    value
}

pub struct Reload {
    pub(super) inputs: ConfigInputs,
    pub(super) deployment: Value,
    pub(super) models: BTreeMap<String, Box<RawValue>>,
    pub(super) current: String,
    pub(super) managed: bool,
    pub(super) data: std::path::PathBuf,
}

impl Reload {
    #[cfg(test)]
    pub fn open(
        inputs: ConfigInputs,
        config: &ResolvedCoreConfig,
        engine: &Engine,
    ) -> Result<Self> {
        let startup_model = model(&config.model, &inputs, &config.data_dir, true)?;
        Self::open_with_model(inputs, config, engine, startup_model)
    }

    pub fn open_with_model(
        inputs: ConfigInputs,
        config: &ResolvedCoreConfig,
        engine: &Engine,
        startup_model: Arc<dyn Model>,
    ) -> Result<Self> {
        let path = config.data_dir.join("desktop/default-models.json");
        std::fs::create_dir_all(path.parent().unwrap())?;
        let models: BTreeMap<String, Box<RawValue>> = if path.exists() {
            ensure!(
                path.metadata()?.len() <= 1024 * 1024,
                "model configuration archive exceeds 1 MiB"
            );
            serde_json::from_slice(&std::fs::read(&path)?)?
        } else {
            BTreeMap::new()
        };
        ensure!(
            models.len() <= 128,
            "model configuration archive exceeds 128 revisions"
        );
        let current = config.model.fingerprint();
        for (revision, encoded) in &models {
            // 校验原始登记字节，不能用新增默认字段后的重编码推断旧版本损坏。
            // 后续保存保留原字节，已有 Turn 引用的 revision 不被重写。
            ensure!(
                *revision == format!("{:x}", Sha256::digest(encoded.get().as_bytes())),
                "model configuration archive digest mismatch"
            );
            let previous = SelectedModelConfig::import_archive(encoded.get())?;
            // 本代所选模型已按同一配置和环境构造。仍校验归档原文，只省略重复的 HTTP 客户端与证书加载。
            if *revision == current {
                continue;
            }
            engine.register_default_model_metadata(
                revision.clone(),
                previous.name.clone(),
                parameters(&previous),
            );
            // 退役凭据缺失不阻止服务启动；使用该版本的队列恢复会明确拒绝。
            if let Ok(model) = model(&previous, &inputs, &config.data_dir, false) {
                engine.register_default_model(revision.clone(), model, false);
            }
        }
        let mut reload = Self {
            inputs,
            deployment: deployment(config),
            models,
            current: String::new(),
            managed: config.model_catalog_managed,
            data: config.data_dir.clone(),
        };
        reload.apply(&config.model, engine, Some(startup_model))?;
        Ok(reload)
    }

    pub(super) fn apply(
        &mut self,
        config: &SelectedModelConfig,
        engine: &Engine,
        startup_model: Option<Arc<dyn Model>>,
    ) -> Result<()> {
        let revision = config.fingerprint();
        if revision == self.current {
            return Ok(());
        }
        let model = match startup_model {
            Some(model) => model,
            None => model(config, &self.inputs, &self.data, false)?,
        };
        let mut candidate = self.models.clone();
        candidate.insert(revision.clone(), serde_json::value::to_raw_value(config)?);
        ensure!(
            candidate.len() <= 128,
            "model configuration archive is full (128 revisions); retain queued history and use another data directory"
        );
        let bytes = serde_json::to_vec(&candidate)?;
        ensure!(
            bytes.len() <= 1024 * 1024,
            "model configuration archive exceeds 1 MiB"
        );
        let mut file = tempfile::NamedTempFile::new_in(self.data.join("desktop"))?;
        use std::io::Write;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(self.data.join("desktop/default-models.json"))?;
        std::fs::File::open(self.data.join("desktop"))?.sync_all()?;
        engine.register_default_model_metadata(
            revision.clone(),
            config.name.clone(),
            parameters(config),
        );
        engine.register_default_model(revision.clone(), model, true);
        self.models = candidate;
        self.current = revision;
        Ok(())
    }
}

pub(super) fn requires_fresh_credentials(error: &anyhow::Error) -> bool {
    // 新终端可提供旧服务环境中不存在的凭据；客户端仍须先校验自身配置再安全重启。
    error
        .downcast_ref::<areal_config::ConfigError>()
        .is_some_and(|error| {
            error.kind == areal_config::ConfigErrorKind::MissingValue
                && error.field.starts_with("model.providers.")
                && error.field.ends_with(".api_key_env")
                && matches!(error.source, areal_config::ConfigSource::Env { .. })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_policy_reaches_default_and_catalog_models_from_one_configuration() {
        let temp = tempfile::tempdir().unwrap();
        for policy in [
            areal_config::HistoryThinking::Preserve,
            areal_config::HistoryThinking::Omit,
        ] {
            let mut inputs = ConfigInputs {
                cwd: temp.path().into(),
                homedir: Some(temp.path().into()),
                ..Default::default()
            };
            inputs.overrides.model = Some("fixture".into());
            inputs.overrides.model_endpoint = Some("http://127.0.0.1:9/".into());
            inputs.env.insert(
                "AREAL_HARNESS_HISTORY_THINKING".into(),
                policy.as_str().into(),
            );
            let config = areal_config::load_management_config(&inputs).unwrap();
            let selected = model(&config.model, &inputs, temp.path(), false).unwrap();
            assert_eq!(selected.history_thinking(), policy);
            assert_eq!(
                selected
                    .configure(&Default::default())
                    .unwrap()
                    .history_thinking(),
                policy
            );
            let (catalog, _) = crate::configured_models(&config, &BTreeMap::new()).unwrap();
            assert_eq!(catalog.history_thinking, policy);
        }
    }

    #[test]
    fn management_model_rejects_missing_credential_before_network() {
        let mut inputs = ConfigInputs::default();
        inputs.cwd = std::env::current_dir().unwrap();
        inputs.homedir = Some(inputs.cwd.clone());
        inputs.overrides.model = Some("test".into());
        inputs.overrides.model_endpoint = Some("http://127.0.0.1:1/v1/chat/completions".into());
        inputs.overrides.api_key_env = Some("GROK_API_KEY".into());
        let config = areal_config::load_management_config(&inputs).unwrap();
        let unavailable = model(&config.model, &inputs, &config.data_dir, true).unwrap();
        let error = unavailable.check_work().unwrap_err().to_string();
        assert!(error.contains("MODEL_CREDENTIAL_UNAVAILABLE"));
        assert!(error.contains("GROK_API_KEY"));
        assert!(
            unavailable
                .configure(&Default::default())
                .unwrap()
                .check_work()
                .unwrap_err()
                .to_string()
                .contains("MODEL_CREDENTIAL_UNAVAILABLE")
        );
        assert!(model(&config.model, &inputs, &config.data_dir, false).is_err());
    }

    #[test]
    fn missing_credential_on_reload_preserves_last_valid_revision() {
        let temp = tempfile::tempdir().unwrap();
        let mut inputs = ConfigInputs {
            cwd: temp.path().into(),
            homedir: Some(temp.path().into()),
            ..Default::default()
        };
        inputs.overrides.model = Some("valid".into());
        inputs.overrides.model_endpoint = Some("http://127.0.0.1:1/v1/chat/completions".into());
        let valid = areal_config::load_config(&inputs).unwrap();
        let engine =
            Engine::open(temp.path(), Arc::new(UnconfiguredModel), Default::default()).unwrap();
        let mut reload = Reload::open(inputs.clone(), &valid, &engine).unwrap();
        let revision = reload.current.clone();
        inputs.overrides.api_key_env = Some("MISSING_KEY".into());
        let unavailable = areal_config::load_management_config(&inputs).unwrap();
        let error = reload.apply(&unavailable.model, &engine, None).unwrap_err();
        assert!(requires_fresh_credentials(&error));
        assert!(!requires_fresh_credentials(&anyhow::anyhow!(
            "archive full"
        )));
        assert_eq!(reload.current, revision);
        assert_eq!(reload.models.len(), 1);
    }
    #[test]
    fn model_archive_keeps_original_revision_bytes_across_optional_field_additions() {
        for variant in 0..7 {
            let temp = tempfile::tempdir().unwrap();
            let mut inputs = ConfigInputs {
                cwd: temp.path().into(),
                homedir: Some(temp.path().into()),
                ..Default::default()
            };
            inputs.overrides.model = Some("valid".into());
            inputs.overrides.model_endpoint = Some("http://127.0.0.1:1/v1/chat/completions".into());
            inputs.overrides.data_dir = Some(temp.path().to_path_buf());
            let config = areal_config::load_config(&inputs).unwrap();
            let mut encoded = serde_json::to_string(&config.model).unwrap();
            assert!(!encoded.contains("summary_reasoning_effort"));
            assert!(!encoded.contains("summary_preserve_prefix"));
            assert!(!encoded.contains("responses_websocket"));
            assert!(!encoded.contains("responses_prompt_cache"));
            if variant == 1 || variant == 2 {
                encoded = encoded.replace(
                    ",\"temperature\":",
                    ",\"responses_websocket\":false,\"temperature\":",
                );
            }
            if variant == 2 {
                encoded = encoded.replace(",\"reasoning_summary\":", ",\"summary_reasoning_effort\":null,\"summary_max_output_tokens\":null,\"reasoning_summary\":");
            }
            if variant == 3 {
                encoded = encoded.replace(",\"temperature\":", ",\"summary_reasoning_effort\":\"low\",\"summary_max_output_tokens\":4096,\"temperature\":");
            }
            if variant == 4 {
                encoded = encoded.replace(
                    ",\"temperature\":",
                    ",\"summary_preserve_prefix\":false,\"temperature\":",
                );
            }
            if variant >= 5 {
                encoded = encoded.replace(
                    "\"history_thinking\":\"preserve\"",
                    &format!("\"replay_chat_reasoning_content\":{}", variant == 5),
                );
            }
            let revision = format!("{:x}", Sha256::digest(encoded.as_bytes()));
            let path = config.data_dir.join("desktop/default-models.json");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("{{\"{revision}\":{encoded}}}")).unwrap();
            let engine =
                Engine::open(temp.path(), Arc::new(UnconfiguredModel), Default::default()).unwrap();
            let reload = Reload::open(inputs.clone(), &config, &engine).unwrap();
            assert_eq!(reload.models[&revision].get(), encoded);
            if variant >= 5 {
                let imported = SelectedModelConfig::import_archive(&encoded).unwrap();
                let restored_model = model(&imported, &inputs, temp.path(), false).unwrap();
                assert_eq!(
                    restored_model.history_thinking(),
                    if variant == 5 {
                        areal_config::HistoryThinking::Preserve
                    } else {
                        areal_config::HistoryThinking::Omit
                    }
                );
                assert!(
                    serde_json::to_value(&imported)
                        .unwrap()
                        .get("replay_chat_reasoning_content")
                        .is_none()
                );
            }
            let stored: BTreeMap<String, Box<RawValue>> =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(stored[&revision].get(), encoded);
            drop(reload);
            let again = Reload::open(inputs.clone(), &config, &engine).unwrap();
            assert_eq!(again.models[&revision].get(), encoded);
            // 兼容只保留原字节，不豁免完整性校验。
            let corrupted = std::fs::read_to_string(&path)
                .unwrap()
                .replace("valid", "tampered");
            std::fs::write(&path, corrupted).unwrap();
            assert!(
                Reload::open(inputs, &config, &engine)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("digest mismatch")
            );
        }
    }
}
