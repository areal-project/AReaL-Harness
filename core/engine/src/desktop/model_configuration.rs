use super::*;
use serde_json::value::RawValue;

pub struct PreparedModelConfiguration {
    pub catalog: ConfiguredModels,
    pub credentials: BTreeMap<String, String>,
    pub default_revision: String,
    pub default_model: Arc<dyn Model>,
    pub default_name: String,
    pub default_parameters: ModelParameters,
    pub archive: BTreeMap<String, Box<RawValue>>,
    pub status: Value,
}

impl Engine {
    pub fn check_configured_credentials(&self, additions: &BTreeMap<String, String>) -> Result<()> {
        let credentials = self.desktop.credentials.read().unwrap();
        if additions
            .iter()
            .any(|(name, value)| credentials.get(name).is_some_and(|old| old != value))
        {
            return Err(invalid("credential references are immutable"));
        }
        Ok(())
    }

    pub fn model_configuration_status(&self) -> Value {
        self.configuration_status.read().unwrap().clone()
    }

    pub async fn apply_configured_models(
        &self,
        expected: AppliedModelConfiguration,
        prepared: PreparedModelConfiguration,
    ) -> Result<Value> {
        let busy = || invalid("MODEL_CONFIGURATION_BUSY: service must be idle and accepting work");
        let sampled = self.desktop.lifecycle.gate.sample().await;
        if !self.accepting_work() {
            return Err(busy());
        }
        let status = self
            .server_status_bounded(Some(std::time::Duration::from_millis(50)))
            .await
            .filter(|s| s["lifecycle"]["ifIdle"]["allowed"] == true)
            .ok_or_else(busy)?;
        let _catalog_write = self.desktop.catalog_write.lock().await;
        if self.configuration_status.read().unwrap()["applied"] != json!(expected) {
            return Err(Error::Conflict);
        }
        let root = self.store.root().join("desktop");
        let catalog = self.desktop.catalog.read().unwrap().clone();
        let (configured, archive) = (prepared.catalog, prepared.archive);
        // 动态目录写者共用 catalog_write。先准备已 fsync 的私有临时文件，若空闲证据
        // 过时则丢弃；模型与工作准入只在发布持久文件、同步目录和切换内存值时互斥。
        let (configured, candidate, archive_file, catalog_file) = tokio::task::spawn_blocking({
            let root = root.clone();
            move || -> anyhow::Result<_> {
                let candidate = catalog::configured_catalog(&catalog, &configured)?;
                let archive_file =
                    crate::store::stage_metadata(&root, &serde_json::to_vec(&archive)?)?;
                let catalog_file =
                    crate::store::stage_metadata(&root, &serde_json::to_vec(&candidate)?)?;
                Ok((configured, candidate, archive_file, catalog_file))
            }
        })
        .await
        .map_err(invalid)?
        .map_err(invalid)?;
        let admission = self
            .validate_idle_admission(sampled, &status)
            .ok_or_else(busy)?;
        if !self.accepting_work() {
            return Err(busy());
        }
        if self.configuration_status.read().unwrap()["applied"] != json!(expected) {
            return Err(Error::Conflict);
        }
        {
            let _configuration = self.desktop.model_configuration.write().unwrap();
            let mut catalog = self.desktop.catalog.write().unwrap();
            let mut credentials = self.desktop.credentials.write().unwrap();
            for (reference, value) in &prepared.credentials {
                if !valid_id(reference)
                    || value.is_empty()
                    || credentials.get(reference).is_some_and(|old| old != value)
                {
                    return Err(invalid("credential references are immutable"));
                }
            }
            archive_file
                .persist(root.join("default-models.json"))
                .map_err(invalid)?;
            // 崩溃恢复顺序与既有 Store 相同：先保证版本归档可查，才发布引用它的目录。
            #[cfg(unix)]
            std::fs::File::open(&root)
                .and_then(|dir| dir.sync_all())
                .map_err(invalid)?;
            catalog_file
                .persist(root.join("catalog.json"))
                .map_err(invalid)?;
            #[cfg(unix)]
            std::fs::File::open(&root)
                .and_then(|dir| dir.sync_all())
                .map_err(invalid)?;
            credentials.extend(prepared.credentials);
            *catalog = candidate;
            *self.desktop.configured_models.write().unwrap() = configured;
            self.desktop.provider_models.lock().unwrap().clear();
            self.register_default_model_metadata(
                prepared.default_revision.clone(),
                prepared.default_name,
                prepared.default_parameters,
            );
            self.register_default_model(prepared.default_revision, prepared.default_model, true);
            *self.configuration_status.write().unwrap() = prepared.status.clone();
        }
        drop(admission);
        self.emit_model_catalog_changed();
        let cells: Vec<_> = self.threads.read().await.values().cloned().collect();
        for cell in cells {
            cell.emit(
                "areal/server/configurationChanged",
                json!({"threadId":cell.id,"configuration":prepared.status}),
            );
        }
        Ok(prepared.status)
    }
}
