use super::*;

impl Engine {
    pub(super) fn prepare_submit_config(
        &self,
        previous: &EffectiveConfig,
        model: Option<ModelRef>,
        parameters: Option<TurnSubmitParameters>,
        options: Option<TurnSubmitOptions>,
    ) -> Result<EffectiveConfig> {
        let requested_effort = parameters
            .as_ref()
            .and_then(|parameters| parameters.reasoning_effort.clone());
        let mut config = previous.clone();
        config.revision = config.revision.checked_add(1).ok_or(Error::Conflict)?;
        let mut values = if model
            .as_ref()
            .is_some_and(|m| Some(m) != previous.model.as_ref())
        {
            ModelParameters::default()
        } else {
            previous.parameters.clone()
        };
        if let Some(patch) = parameters {
            if patch.reasoning_effort.is_none() && patch.service_tier.is_none() {
                return Err(invalid("empty model parameters"));
            }
            if let Some(tier) = patch.service_tier {
                if !matches!(tier.as_str(), "fast" | "default") {
                    return Err(invalid("invalid service tier"));
                }
                values.service_tier = Some(tier);
            }
            if let Some(effort) = patch.reasoning_effort {
                values.reasoning_effort = Some(effort);
            }
        }
        if let Some(model) = model {
            // 只替换模型相关字段，保留原有 Profile、技能、工具边界和用户指令。
            let resolved = self.resolve_config(None, Some(model), values, config.revision)?;
            config.model = resolved.model;
            config.default_model_revision = resolved.default_model_revision;
            config.provider = resolved.provider;
            config.parameters = resolved.parameters;
            config.context_window = resolved.context_window;
            self.validate_config_model(&config)?;
        } else {
            // 先换成当前目录中的 provider，再按活跃 provider 合并参数。这样目录热切换后，
            // 旧快照中的协议专属参数不会在补丁应用前触发错误。
            {
                let _configuration = self.desktop.model_configuration.read().unwrap();
                if let Some(model) = &config.model {
                    let provider = self.provider(&model.provider_id).map_err(|error| match error {
                        Error::NotFound => invalid(format!(
                            "MODEL_NOT_CONFIGURED: provider '{}' is unavailable in this Core; select a configured API model or connect to a Core with this provider available",
                            model.provider_id
                        )),
                        error => error,
                    })?;
                    config.provider = Some(provider);
                }
                self.update_model_parameters(&mut config, values);
            }
            self.pin_desktop_default(&mut config);
            self.validate_config_model(&config)?;
        }
        // 部分适配器会静默移除不支持的推理参数，提交时必须明确拒绝显式参数，
        // 同时清掉 provider 或旧线程配置继承的参数。
        if self
            .configured_model(&config)?
            .capabilities()
            .declared
            .is_some_and(|capabilities| !capabilities.reasoning)
        {
            if requested_effort
                .as_deref()
                .is_some_and(|value| value != "default")
            {
                return Err(invalid("MODEL_REASONING_EFFORT_UNSUPPORTED"));
            }
            config.parameters.reasoning_effort = None;
        }
        if let Some(options) = options {
            if options.permission_preset == PermissionPreset::FullAccess && config.read_only {
                return Err(invalid("FULL_ACCESS_UNAVAILABLE: read-only profile"));
            }
            config.options.permission_preset = Some(options.permission_preset);
        }
        self.apply_client_permissions(&mut config)?;
        Ok(config)
    }
}
