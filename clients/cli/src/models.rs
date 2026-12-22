//! 快速只读模型目录查询：直接读取 `config.toml` 与符合 Host 来源边界的凭据槽位元数据，不启动服务或写入状态目录。
use anyhow::Result;
use areal_config::{ConfigInputs, ConfigOverrides, models};
use areal_host::{CredentialBinding, OfflineBindings};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    ffi::OsString,
    io::Write,
    path::{Path, PathBuf},
};

pub const ALL_REASONING_EFFORTS: &[&str] = &[
    "default", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];

#[derive(clap::Args)]
pub struct Options {
    /// 以机器可读 JSON 输出模型目录。
    #[arg(long)]
    pub json: bool,
    /// 指定配置文件路径，默认读取 AREAL_HARNESS_HOME/config.toml。
    #[arg(long)]
    pub config: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: String,
    pub provider_id: String,
    pub name: String,
    pub reasoning_efforts: Vec<String>,
    pub available: bool,
    pub credential_binding: CredentialBinding,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelListOutput {
    pub default_model: Option<String>,
    pub models: Vec<ModelEntry>,
}

pub fn run(options: Options) -> Result<()> {
    let env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    let cwd = std::env::current_dir()?;
    let homedir = std::env::home_dir();
    let output =
        collect_models_with_service_home(&cwd, homedir.as_deref(), &env, options.config, None)?;
    let mut out = std::io::stdout().lock();
    if options.json {
        serde_json::to_writer(&mut out, &output)?;
        out.write_all(b"\n")?;
    } else {
        write_table(&mut out, &output)?;
    }
    out.flush()?;
    Ok(())
}

#[cfg(test)]
pub fn collect_models(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    config_file: Option<PathBuf>,
) -> Result<ModelListOutput> {
    collect_models_with_service_home(cwd, homedir, env, config_file, None)
}

pub fn collect_models_with_service_home(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    config_file: Option<PathBuf>,
    override_service_home: Option<&Path>,
) -> Result<ModelListOutput> {
    let inputs = ConfigInputs {
        cwd: cwd.to_path_buf(),
        homedir: homedir.map(Path::to_path_buf),
        env: env.clone(),
        config_file,
        overrides: ConfigOverrides::default(),
    };
    let (catalog, resolved) = models::read_resolved(&inputs, &[])?;
    let bindings = OfflineBindings::new(&inputs, &resolved, override_service_home);
    let mut entries = Vec::new();
    for provider in &catalog.data {
        if !provider.enabled {
            continue;
        }
        let api_key_env =
            if resolved.model.provider == provider.id && !resolved.model.name.is_empty() {
                resolved.model.api_key_env.as_deref()
            } else {
                provider.api_key_env.as_deref()
            };
        let credential_binding = bindings.resolve(&inputs, api_key_env);
        for model in &provider.models {
            if !model.enabled {
                continue;
            }
            let reasoning_efforts = model_reasoning_efforts(model.capabilities.as_ref());
            let name = model
                .display_name
                .clone()
                .unwrap_or_else(|| model.id.clone());
            entries.push(ModelEntry {
                id: format!("{}:{}", provider.id, model.id),
                provider_id: provider.id.clone(),
                name,
                reasoning_efforts,
                available: credential_binding.bound(),
                credential_binding,
            });
        }
    }

    // 兼容仅配置了单模型 `[model]` 或环境变量（无 `[model.providers]` 目录）的场景。
    if entries.is_empty() && !resolved.model.name.is_empty() && !resolved.model.endpoint.is_empty()
    {
        let provider_id = if resolved.model.provider.is_empty() {
            "default".to_owned()
        } else {
            resolved.model.provider.clone()
        };
        let credential_binding = bindings.resolve(&inputs, resolved.model.api_key_env.as_deref());
        entries.push(ModelEntry {
            id: format!("{provider_id}:{}", resolved.model.name),
            provider_id,
            name: resolved.model.name.clone(),
            reasoning_efforts: default_reasoning_efforts(),
            available: credential_binding.bound(),
            credential_binding,
        });
    }

    let default_model = catalog
        .default_model
        .as_ref()
        .map(|reference| format!("{}:{}", reference.provider_id, reference.model_id))
        .filter(|id| entries.iter().any(|entry| &entry.id == id))
        .or_else(|| {
            if !resolved.model.name.is_empty() {
                let provider_id = if resolved.model.provider.is_empty() {
                    "default"
                } else {
                    resolved.model.provider.as_str()
                };
                let candidate = format!("{provider_id}:{}", resolved.model.name);
                if entries.iter().any(|entry| entry.id == candidate) {
                    return Some(candidate);
                }
            }
            None
        })
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.available)
                .or_else(|| entries.first())
                .map(|entry| entry.id.clone())
        });

    Ok(ModelListOutput {
        default_model,
        models: entries,
    })
}

fn default_reasoning_efforts() -> Vec<String> {
    ALL_REASONING_EFFORTS
        .iter()
        .map(|effort| (*effort).to_owned())
        .collect()
}

fn model_reasoning_efforts(capabilities: Option<&models::ModelCapabilities>) -> Vec<String> {
    let Some(capabilities) = capabilities else {
        return default_reasoning_efforts();
    };
    if !capabilities.reasoning {
        return Vec::new();
    }
    match &capabilities.reasoning_effort_options {
        Some(options) if !options.is_empty() => {
            let mut result = vec!["default".to_owned()];
            for option in options {
                if !result.contains(option) {
                    result.push(option.clone());
                }
            }
            result
        }
        _ => default_reasoning_efforts(),
    }
}

pub const VAULT_NOTE: &str =
    "; credential bound in local Host Vault (runtime availability verified on connect)";

pub fn validate_binding(
    inputs: &ConfigInputs,
    config: &areal_config::ResolvedCoreConfig,
) -> Result<Option<&'static str>> {
    let Some(name) = config.model.api_key_env.as_deref() else {
        return Ok(None);
    };
    match OfflineBindings::new(inputs, config, None).resolve(inputs, Some(name)) {
        CredentialBinding::VaultBoundUnverified => Ok(Some(VAULT_NOTE)),
        CredentialBinding::Env | CredentialBinding::NotRequired => Ok(None),
        state => anyhow::bail!(
            "{}: export {name} before starting the CLI, TUI or ACP client, or select another model",
            state.label()
        ),
    }
}

fn write_table(out: &mut impl Write, output: &ModelListOutput) -> Result<()> {
    if output.models.is_empty() {
        writeln!(out, "No configured models.")?;
        return Ok(());
    }
    writeln!(
        out,
        "{:<36} {:<16} {:<24} {:<10} DEFAULT BINDING",
        "ID", "PROVIDER", "NAME", "AVAILABLE"
    )?;
    for entry in &output.models {
        let is_default = output.default_model.as_deref() == Some(entry.id.as_str());
        writeln!(
            out,
            "{:<36} {:<16} {:<24} {:<10} {} {}",
            entry.id,
            entry.provider_id,
            entry.name,
            if entry.credential_binding == CredentialBinding::VaultBoundUnverified {
                "unverified"
            } else if entry.available {
                "yes"
            } else {
                "no"
            },
            if is_default { "*" } else { " " },
            entry.credential_binding.label()
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_ready_import(home: &Path) -> String {
        let request = uuid::Uuid::new_v4().to_string();
        let source = uuid::Uuid::new_v4().to_string();
        let dir = home.join("host/imports").join(&request);
        std::fs::create_dir_all(&dir).unwrap();
        // 过渡：到 0.2.0 删，旧服务目录字段随 Host 导入窗口结束移除。
        std::fs::write(dir.join("record.json"),json!({"requestId":request,"sourceId":source,"phase":"registered","source":{"profile":"/profile","coreHome":"/core","legacyServiceHome":"/legacy"},"manifestDigest":"","bindings":[],"originals":[],"secrets":[],"vaultReceipts":[],"fences":[],"blockers":[]}).to_string()).unwrap();
        source
    }

    fn write_vault_slot(home: &Path, source: &str, reference: &str) {
        let slots = home.join("host/vault-slots");
        std::fs::create_dir_all(&slots).unwrap();
        let slot = if reference == "AREAL_CREDENTIAL_areal_openai" {
            format!(r#"{{"kind":"subscriptionTransport","sourceId":"{source}"}}"#)
        } else {
            format!(
                r#"{{"kind":"providerCredential","sourceId":"{source}","reference":"{reference}"}}"#
            )
        };
        let digest = areal_local_service::storage::digest(slot.as_bytes());
        std::fs::write(
            slots.join(format!("{digest}.json")),
            format!(
                r#"{{"slot":{slot},"revision":1,"entryId":"{}"}}"#,
                uuid::Uuid::new_v4()
            ),
        )
        .unwrap();
    }

    #[test]
    fn empty_home_returns_empty_catalog_without_creating_files() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );
        let output = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert_eq!(output.default_model, None);
        assert!(output.models.is_empty());
        assert!(!home.exists(), "models list must remain strictly read-only");
    }

    #[test]
    fn reads_config_catalog_and_sole_ready_vault_source_without_starting_services() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            r#"
schema_version = 1
[model]
catalog_version = 1
provider = "local"
name = "alpha"

[model.providers.local]
name = "Local"
endpoint = "http://127.0.0.1:9/v1/chat/completions"
protocol = "chat-completions"
api_key_env = "AREAL_CREDENTIAL_LOCAL_KEY"
models = [
  { id = "alpha", display_name = "Alpha", capabilities = { tools = true, vision = true, reasoning = true, reasoning_effort_options = ["low", "high"] } },
  { id = "beta", display_name = "Beta", capabilities = { tools = true, vision = false, reasoning = false } },
]
"#,
        )
        .unwrap();
        write_vault_slot(
            &home,
            &write_ready_import(&home),
            "AREAL_CREDENTIAL_LOCAL_KEY",
        );
        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );
        let output = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert_eq!(output.default_model.as_deref(), Some("local:alpha"));
        assert_eq!(output.models.len(), 2);
        assert_eq!(output.models[0].id, "local:alpha");
        assert!(output.models[0].available);
        assert_eq!(
            output.models[0].reasoning_efforts,
            vec!["default", "low", "high"]
        );
        assert_eq!(output.models[1].id, "local:beta");
        assert!(output.models[1].available);
        assert!(output.models[1].reasoning_efforts.is_empty());
    }

    #[test]
    fn external_config_and_ambiguous_multi_source_vaults_do_not_claim_unrelated_credentials() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let cfg = r#"
schema_version = 1
[model]
catalog_version = 1
provider = "local"
name = "alpha"

[model.providers.local]
name = "Local"
endpoint = "http://127.0.0.1:9/v1/chat/completions"
protocol = "chat-completions"
api_key_env = "AREAL_CREDENTIAL_SHARED"
models = [{ id = "alpha" }]
"#;
        std::fs::write(home.join("config.toml"), cfg).unwrap();
        let external_cfg = root.path().join("external.toml");
        std::fs::write(&external_cfg, cfg).unwrap();

        write_vault_slot(&home, &write_ready_import(&home), "AREAL_CREDENTIAL_SHARED");
        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );

        // 1. 外部 --config 不能复用共享 Host 保险库槽位。
        let ext = collect_models(root.path(), Some(root.path()), &env, Some(external_cfg)).unwrap();
        assert_eq!(ext.models.len(), 1);
        assert!(
            !ext.models[0].available,
            "external --config must not claim shared Host vault slots"
        );

        // 2. 隔离 service home（如 --data-dir）不能复用调用方默认 ~/.areal 保险库槽位。
        let isolated = collect_models_with_service_home(
            root.path(),
            Some(root.path()),
            &env,
            None,
            Some(&root.path().join("isolated-host")),
        )
        .unwrap();
        assert!(!isolated.models[0].available);

        // 3. 多个就绪来源对未绑定 CLI 项目存在歧义，保守视为不可用。
        write_ready_import(&home);
        let multi = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert!(
            !multi.models[0].available,
            "multiple ready sources are ambiguous and must not be claimed as available"
        );
    }

    #[test]
    fn recognizes_subscription_transport_slot_with_sole_ready_source_and_owner() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            r#"
schema_version = 1
[model]
catalog_version = 1
provider = "openai"
name = "gpt-5"

[model.providers.openai]
name = "OpenAI Subscription"
endpoint = "http://127.0.0.1:9/v1/responses"
protocol = "chat-completions"
api_key_env = "AREAL_CREDENTIAL_areal_openai"
models = [{ id = "gpt-5" }]
"#,
        )
        .unwrap();
        let source = write_ready_import(&home);
        write_vault_slot(&home, &source, "AREAL_CREDENTIAL_areal_openai");
        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );

        // 缺少 subscription-owners/<source>.json 时保守报告不可用。
        let without_owner = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert_eq!(without_owner.models.len(), 1);
        assert!(!without_owner.models[0].available);

        // 存在有效订阅主体与唯一来源时，识别 AREAL_CREDENTIAL_areal_openai 为可用。
        let owners = home.join("host/subscription-owners");
        std::fs::create_dir_all(&owners).unwrap();
        std::fs::write(
            owners.join(format!("{source}.json")),
            r#"{"owner":"nativeV1"}"#,
        )
        .unwrap();
        let with_owner = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert_eq!(with_owner.models.len(), 1);
        assert!(with_owner.models[0].available);
    }
}
