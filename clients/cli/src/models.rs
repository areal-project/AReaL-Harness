//! 快速只读模型目录查询：直接读取 `config.toml` 与 Host 凭据槽位元数据，不启动服务或写入状态目录。
use anyhow::Result;
use areal_config::{
    ConfigInputs, ConfigOverrides,
    models::{self, CredentialState},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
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
    let output = collect_models(&cwd, homedir.as_deref(), &env, options.config)?;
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

pub fn collect_models(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    config_file: Option<PathBuf>,
) -> Result<ModelListOutput> {
    let inputs = ConfigInputs {
        cwd: cwd.to_path_buf(),
        homedir: homedir.map(Path::to_path_buf),
        env: env.clone(),
        config_file,
        overrides: ConfigOverrides::default(),
    };
    let config_home = resolve_home(homedir, env);
    let stored_refs = read_vault_credential_references(config_home.as_deref());
    let stored_list: Vec<String> = stored_refs.iter().cloned().collect();
    let (catalog, resolved) = models::read_resolved(&inputs, &stored_list)?;

    let mut entries = Vec::new();
    for provider in &catalog.data {
        if !provider.enabled {
            continue;
        }
        let cred_state = catalog.credential_states.get(&provider.id);
        let api_key_env =
            if resolved.model.provider == provider.id && !resolved.model.name.is_empty() {
                resolved.model.api_key_env.as_deref()
            } else {
                provider.api_key_env.as_deref()
            };
        let provider_available = matches!(
            cred_state,
            Some(CredentialState::NotRequired | CredentialState::Available)
        ) || api_key_env.is_some_and(|name| stored_refs.contains(name));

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
                available: provider_available,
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
        let available = match resolved.model.api_key_env.as_deref() {
            None => true,
            Some(name) => {
                areal_config::credential_value(env, name).is_some() || stored_refs.contains(name)
            }
        };
        entries.push(ModelEntry {
            id: format!("{provider_id}:{}", resolved.model.name),
            provider_id,
            name: resolved.model.name.clone(),
            reasoning_efforts: default_reasoning_efforts(),
            available,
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

fn resolve_home(homedir: Option<&Path>, env: &BTreeMap<OsString, OsString>) -> Option<PathBuf> {
    if let Some(value) = env.get(std::ffi::OsStr::new("AREAL_HARNESS_HOME"))
        && !value.is_empty()
    {
        return Some(PathBuf::from(value));
    }
    homedir.map(|dir| dir.join(".areal"))
}

/// 只读扫描 `<home>/host/vault-slots/*.json` 中已存储的凭据引用名；绝不访问钥匙串或解密密钥。
fn read_vault_credential_references(home: Option<&Path>) -> BTreeSet<String> {
    let mut refs = BTreeSet::new();
    let Some(home) = home else {
        return refs;
    };
    let slots_dir = home.join("host/vault-slots");
    let Ok(entries) = std::fs::read_dir(&slots_dir) else {
        return refs;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let has_entry = value
            .get("entryId")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty());
        if !has_entry {
            continue;
        }
        let slot = &value["slot"];
        if slot["kind"] == "providerCredential"
            && let Some(reference) = slot["reference"].as_str()
            && !reference.is_empty()
        {
            refs.insert(reference.to_owned());
        }
    }
    refs
}

fn write_table(out: &mut impl Write, output: &ModelListOutput) -> Result<()> {
    if output.models.is_empty() {
        writeln!(out, "No configured models.")?;
        return Ok(());
    }
    writeln!(
        out,
        "{:<36} {:<16} {:<24} {:<10} DEFAULT",
        "ID", "PROVIDER", "NAME", "AVAILABLE"
    )?;
    for entry in &output.models {
        let is_default = output.default_model.as_deref() == Some(entry.id.as_str());
        writeln!(
            out,
            "{:<36} {:<16} {:<24} {:<10} {}",
            entry.id,
            entry.provider_id,
            entry.name,
            if entry.available { "yes" } else { "no" },
            if is_default { "*" } else { "" }
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
    fn reads_config_catalog_and_vault_slot_metadata_without_starting_services() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        std::fs::create_dir_all(home.join("host/vault-slots")).unwrap();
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
        std::fs::write(
            home.join("host/vault-slots/slot1.json"),
            serde_json::to_vec(&json!({
                "slot": {
                    "kind": "providerCredential",
                    "sourceId": "default",
                    "reference": "AREAL_CREDENTIAL_LOCAL_KEY"
                },
                "revision": 1,
                "entryId": "entry-1",
                "receipt": null
            }))
            .unwrap(),
        )
        .unwrap();

        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );
        let output = collect_models(root.path(), Some(root.path()), &env, None).unwrap();
        assert_eq!(output.default_model.as_deref(), Some("local:alpha"));
        assert_eq!(output.models.len(), 2);
        assert_eq!(output.models[0].id, "local:alpha");
        assert_eq!(output.models[0].provider_id, "local");
        assert_eq!(output.models[0].name, "Alpha");
        assert!(output.models[0].available);
        assert_eq!(
            output.models[0].reasoning_efforts,
            vec!["default", "low", "high"]
        );
        assert_eq!(output.models[1].id, "local:beta");
        assert!(output.models[1].available);
        assert!(output.models[1].reasoning_efforts.is_empty());
    }
}
