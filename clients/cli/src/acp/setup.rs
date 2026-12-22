//! 预检只读。只有显式保存才可启动 Host，并通过认证连接提交。
use anyhow::{Result, ensure};
use areal_config::{ConfigInputs, models};
use std::io::{self, Write};
use std::path::PathBuf;

fn prompt(label: &str) -> Result<String> {
    eprint!("{label} ");
    io::stderr().flush()?;
    let mut value = String::new();
    ensure!(io::stdin().read_line(&mut value)? > 0, "Setup cancelled");
    Ok(value.trim().to_owned())
}

#[derive(Default, clap::Args)]
pub struct Options {
    #[arg(long)]
    pub config: Option<PathBuf>,
    /// 将指定变量的值保存到本机 Host Vault，仅传变量名。
    #[arg(long,requires_all=["provider","model","endpoint"])]
    pub(super) save_key_env: Option<String>,
    #[arg(long, requires = "save_key_env")]
    pub(super) provider: Option<String>,
    #[arg(long, requires = "save_key_env")]
    pub(super) model: Option<String>,
    /// 完整的 Chat Completions 地址。已有供应商更换地址须重新提供密钥。
    #[arg(long, requires = "save_key_env")]
    pub(super) endpoint: Option<String>,
    /// 多个已发布 GUI 来源时明确选择授权范围。
    #[arg(long, requires = "save_key_env")]
    pub(super) source_id: Option<String>,
    /// 仅向运行中的 Host 查询原请求，不重新提交。
    #[arg(long,conflicts_with_all=["save_key_env","config"])]
    pub(super) receipt: Option<String>,
}

pub async fn run(options: Options, service_home: Option<PathBuf>) -> Result<()> {
    if let Some(id) = options.receipt {
        let receipt = areal_host::Client::connect()
            .await?
            .setup_receipt(&id)
            .await?;
        println!("{receipt}");
        return Ok(());
    }
    let config_file = options.config;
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
        let list = crate::models::collect_models_with_service_home(
            &inputs.cwd,
            inputs.homedir.as_deref(),
            &inputs.env,
            inputs.config_file.clone(),
            service_home.as_deref(),
        )?;
        Ok(list
            .models
            .into_iter()
            .find(|model| model.available && Some(&model.id) == list.default_model.as_ref()))
    };
    if options.save_key_env.is_none()
        && let Some(model) = available()?
    {
        if model.credential_binding == areal_host::CredentialBinding::VaultBoundUnverified {
            eprintln!(
                "Model {} configured (vault_bound_unverified){}",
                model.id,
                crate::models::VAULT_NOTE
            );
        } else {
            eprintln!(
                "Model {} configured ({}).",
                model.id,
                model.credential_binding.label()
            );
        }
        return Ok(());
    }
    if options.save_key_env.is_none() {
        let bindings =
            areal_host::OfflineBindings::new(&inputs, &resolved, service_home.as_deref());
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
    }
    let home = service_home
        .clone()
        .unwrap_or(areal_local_service::raw_home()?);
    let provider_id = match options.provider {
        Some(name) => name,
        None => prompt("New provider ID (blank to cancel):")?,
    };
    ensure!(!provider_id.is_empty(), "Setup cancelled");
    let (expected_config_revision, expected_slot_revision) =
        areal_host::setup_versions(&home, &resolved, &provider_id)?;
    let (endpoint, model_id, api_key, api_key_env) = if let Some(name) = options.save_key_env {
        let key = areal_config::credential_value(&inputs.env, &name)
            .ok_or_else(|| anyhow::anyhow!("Export the specified key before saving"))?;
        (
            options.endpoint.unwrap(),
            options.model.unwrap(),
            Some(key.to_owned()),
            None,
        )
    } else {
        let endpoint = prompt("Full chat completions endpoint URL:")?;
        let model = prompt("Model ID:")?;
        let name = prompt("API key environment variable NAME only (blank for no auth):")?;
        ensure!(
            name.is_empty() || areal_config::credential_value(&inputs.env, &name).is_some(),
            "Export the key before running setup and launching the CLI, TUI or ACP client"
        );
        (endpoint, model, None, (!name.is_empty()).then_some(name))
    };
    let host = areal_host::Client::connect_or_start_at(home).await?;
    let request_id = uuid::Uuid::new_v4().to_string();
    eprintln!("Setup request {request_id}");
    let receipt = host
        .commit_setup(areal_protocol::host::LocalSetupCommitParams {
            request_id: request_id.clone(),
            expected_generation: host.identity().generation.clone(),
            expected_config_revision,
            expected_slot_revision,
            provider_id,
            model_id,
            endpoint,
            api_key,
            api_key_env,
            source_id: options.source_id,
        })
        .await?;
    match receipt["state"].as_str() {
        Some("completed") => {
            eprintln!("Model configuration saved. Runtime availability is checked on connect.")
        }
        Some("rejected") => anyhow::bail!("Setup rejected ({})", receipt["code"]),
        _ => anyhow::bail!("UNKNOWN. Check setup --receipt {request_id} before saving again."),
    }
    Ok(())
}
