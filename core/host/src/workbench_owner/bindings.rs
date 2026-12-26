//! 离线只读取已发布元数据，不物化槽、不调用凭据后端。
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialBinding {
    NotRequired,
    Env,
    VaultBoundUnverified,
    MultiSourceConflict,
    MigrationPending,
    InvalidMetadata,
    MissingEnv,
    TargetChanged,
}

impl Serialize for CredentialBinding {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.label())
    }
}

impl CredentialBinding {
    pub fn label(self) -> &'static str {
        match self {
            Self::NotRequired => "not_required",
            Self::Env => "env",
            Self::VaultBoundUnverified => "vault_bound_unverified",
            Self::MultiSourceConflict => "multi_source_conflict",
            Self::MigrationPending => "migration_pending",
            Self::InvalidMetadata => "invalid_metadata",
            Self::TargetChanged => "target_changed",
            Self::MissingEnv => "missing_env",
        }
    }

    pub fn bound(self) -> bool {
        matches!(
            self,
            Self::NotRequired | Self::Env | Self::VaultBoundUnverified
        )
    }
}

pub struct OfflineBindings {
    registry: WorkbenchOwner,
    providers: Result<setup::ProviderBindings, CredentialBinding>,
    source: Result<String, CredentialBinding>,
}

pub(crate) fn shared_config(home: &Path, config_home: &Path, path: Option<&Path>) -> bool {
    let same = |p: &Path| p == home || p.canonicalize().is_ok_and(|v| v == home);
    !std::fs::symlink_metadata(home.join("config.toml")).is_ok_and(|m| m.is_symlink())
        && same(config_home)
        && path.is_none_or(|p| {
            p.file_name().is_some_and(|n| n == "config.toml") && p.parent().is_some_and(same)
        })
}

impl OfflineBindings {
    pub fn new(
        inputs: &areal_config::ConfigInputs,
        config: &areal_config::ResolvedCoreConfig,
        service: Option<&Path>,
    ) -> Self {
        let home = service
            .or_else(|| {
                inputs
                    .env
                    .get(std::ffi::OsStr::new("AREAL_HARNESS_SERVICE_HOME"))
                    .map(Path::new)
            })
            .unwrap_or(&config.home);
        let home = home.canonicalize().unwrap_or_else(|_| home.to_owned());
        let registry = WorkbenchOwner::reader(&home);
        let source = if !shared_config(&home, &config.home, config.config_file.as_deref())
            || !home.join("host/imports").is_dir()
        {
            Err(CredentialBinding::MissingEnv)
        } else {
            match registry.ready_sources() {
                Ok(ids) if ids.len() == 1 => Ok(ids.into_iter().next().unwrap()),
                Ok(ids) if ids.is_empty() => Err(CredentialBinding::MissingEnv),
                Ok(_) => Err(CredentialBinding::MultiSourceConflict),
                Err(_) => Err(CredentialBinding::InvalidMetadata),
            }
        };
        let providers = registry
            .provider_bindings(inputs, source.as_deref().ok())
            .map_err(|_| CredentialBinding::InvalidMetadata);
        Self {
            registry,
            source,
            providers,
        }
    }

    pub fn resolve(
        &self,
        inputs: &areal_config::ConfigInputs,
        name: Option<&str>,
    ) -> CredentialBinding {
        use CredentialBinding::*;
        let Some(name) = name else { return NotRequired };
        if areal_config::credential_value(&inputs.env, name).is_some() {
            return Env;
        }
        if !name.starts_with("AREAL_CREDENTIAL_") {
            return MissingEnv;
        }
        if setup::setup_id(name).is_some() {
            match &self.providers {
                Err(state) => return *state,
                Ok(view) if view.slots.contains_key(name) => return VaultBoundUnverified,
                Ok(view) => {
                    if let Some(reason) = view.unavailable.get(name) {
                        return *reason;
                    }
                }
            }
        }
        let source = match &self.source {
            Ok(id) => id,
            Err(state) => return *state,
        };
        let slot = vault::Slot::model(source, name);
        let check = || -> Result<bool> {
            if matches!(slot, vault::Slot::SubscriptionTransport { .. })
                && !self
                    .registry
                    .vault
                    .subscription_owner(source)?
                    .is_some_and(|o| o.is_object())
            {
                return Ok(false);
            }
            self.registry
                .vault
                .bound_offline(&slot, self.registry.vault_seed(&slot)?)
        };
        match check() {
            Ok(true) => VaultBoundUnverified,
            Ok(false) => MissingEnv,
            Err(e)
                if e.downcast_ref::<wire::Error>()
                    .is_some_and(|e| e.code == "migrationPending") =>
            {
                MigrationPending
            }
            Err(_) => InvalidMetadata,
        }
    }
}
