use super::*;

impl Engine {
    pub(super) fn prepare_submit_config(
        &self,
        previous: &EffectiveConfig,
        model: Option<ModelRef>,
        parameters: Option<TurnSubmitParameters>,
        options: Option<TurnSubmitOptions>,
    ) -> Result<EffectiveConfig> {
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
            self.update_model_parameters(&mut config, values);
            self.refresh_live_config_under_gate(&mut config)?;
        }
        // 部分适配器会静默移除不支持的推理参数，提交时必须明确拒绝。
        if config
            .parameters
            .reasoning_effort
            .as_deref()
            .is_some_and(|v| v != "default")
            && self
                .configured_model(&config)?
                .capabilities()
                .declared
                .is_some_and(|c| !c.reasoning)
        {
            return Err(invalid("MODEL_REASONING_EFFORT_UNSUPPORTED"));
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
