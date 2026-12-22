//! 终端认证在独立进程中完成，只配置模型及凭据引用。
use anyhow::{Result, ensure};
use areal_config::{ConfigInputs, ModelProtocolConfig, models};
use std::io::{self, Write};
use std::path::PathBuf;

fn prompt(label: &str) -> Result<String> {
    eprint!("{label} ");
    io::stderr().flush()?;
    let mut value = String::new();
    ensure!(io::stdin().read_line(&mut value)? > 0, "Setup cancelled");
    Ok(value.trim().to_owned())
}

pub fn run(config_file: Option<PathBuf>, service_home: Option<PathBuf>) -> Result<()> {
    let inputs = ConfigInputs {
        cwd: std::env::current_dir()?,
        homedir: std::env::home_dir(),
        env: std::env::vars_os().collect(),
        config_file,
        ..Default::default()
    };
    let (catalog, resolved) = models::read_resolved(&inputs, &[])?;
    eprintln!("Model configuration: {}", catalog.path.display());
    let available = || -> Result<Option<crate::models::ModelEntry>> {
        Ok(crate::models::collect_models_with_service_home(
            &inputs.cwd,
            inputs.homedir.as_deref(),
            &inputs.env,
            inputs.config_file.clone(),
            service_home.as_deref(),
        )?
        .models
        .into_iter()
        .find(|model| model.available))
    };
    if let Some(model) = available()? {
        if model.credential_binding == areal_host::CredentialBinding::VaultBoundUnverified {
            eprintln!("Model {} configured{}", model.id, crate::models::VAULT_NOTE);
        } else {
            eprintln!(
                "Model {} configured ({}).",
                model.id,
                model.credential_binding.label()
            );
        }
        return Ok(());
    }
    let bindings = areal_host::OfflineBindings::new(&inputs, &resolved, service_home.as_deref());
    let mut references = std::collections::BTreeMap::new();
    for provider in &catalog.data {
        if !provider.enabled {
            continue;
        }
        if let Some(name) = &provider.api_key_env {
            references.insert(&provider.id, name);
        }
    }
    if let Some(name) = &resolved.model.api_key_env {
        references.insert(&resolved.model.provider, name);
    }
    for (id, name) in references {
        let state = bindings.resolve(&inputs, Some(name));
        if !state.bound() {
            eprintln!(
                "Provider {id} ({}). Export {name} before starting the CLI, TUI or ACP client.",
                state.label()
            );
            if name.starts_with("AREAL_CREDENTIAL_") {
                eprintln!(
                    "For a desktop provider, check its Vault binding in the same Space and use the shared configuration."
                );
            }
        }
    }
    let provider_id = prompt("New provider ID (blank to cancel):")?;
    ensure!(!provider_id.is_empty(), "Setup cancelled");
    let endpoint = prompt("Full chat completions endpoint URL:")?;
    let model_id = prompt("Model ID:")?;
    let key = prompt("API key environment variable NAME only (blank for no auth):")?;
    ensure!(
        key.is_empty() || areal_config::credential_value(&inputs.env, &key).is_some(),
        "Export the key before running setup and launching the CLI, TUI or ACP client"
    );
    let mut providers = catalog.data;
    providers.push(models::ProviderConfig {
        id: provider_id.clone(),
        name: provider_id.clone(),
        endpoint,
        protocol: ModelProtocolConfig::ChatCompletions,
        enabled: true,
        api_key_env: (!key.is_empty()).then_some(key),
        parameters: Default::default(),
        models: vec![models::ModelConfig {
            id: model_id.clone(),
            display_name: None,
            enabled: true,
            parameters: Default::default(),
            capabilities: None,
            reported_context_window_tokens: None,
        }],
    });
    models::write(
        &inputs,
        models::ModelConfigurationUpdate {
            expected_revision: catalog.revision,
            data: providers,
            default_model: Some(models::ModelRef {
                provider_id,
                model_id,
            }),
        },
        &[],
    )?;
    ensure!(
        available()?.is_some(),
        "Check model configuration and credentials"
    );
    eprintln!("Model configured. Restart the CLI, TUI or ACP client.");
    Ok(())
}
