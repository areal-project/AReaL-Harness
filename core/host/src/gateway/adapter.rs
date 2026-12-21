//! 网关只路由 Host 命令。原生请求、受理证据与原生回执的解释由 native 模块持有。
use super::*;
use areal_local_service::storage::digest;
use areal_protocol::host::{
    ModelSummary, RemoteProjectModelsPageParams as PageQuery,
    RemoteProjectModelsPageResult as ModelPage, SessionCapabilities,
    SessionCapabilityFlags as Flags,
};
use serde::Deserialize;

#[path = "native.rs"]
pub(super) mod native;
pub(crate) use native::NativeCoreAdapter;
#[path = "adapter_commands.rs"]
mod commands;
pub(crate) const CORE: &str = "areal-core";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Binding {
    pub backend_id: String,
    pub ledger_binding: String,
    pub session_epoch: String,
}

impl Binding {
    pub(super) fn original(row: &Value) -> Result<Option<Self>> {
        let remote = &row["remote"];
        if ["backendId", "ledgerBinding", "sessionEpoch"]
            .iter()
            .all(|k| remote.get(k).is_none())
        {
            return Ok(None);
        }
        let binding: Self =
            serde_json::from_value(remote.clone()).context("RESOURCE_UNAVAILABLE")?;
        ensure!(
            binding.backend_id != CORE
                && !binding.ledger_binding.is_empty()
                && !binding.session_epoch.is_empty(),
            "RESOURCE_UNAVAILABLE"
        );
        Ok(Some(binding))
    }
}

pub(crate) struct Call<'a> {
    pub project: &'a str,
    pub generation: &'a str,
    pub request: &'a Value,
    pub binding: Option<&'a Binding>,
    pub operation: Option<&'a str>,
    pub expected_capabilities: Option<&'a str>,
}

// 外部准入证据在本阶段仅由测试适配器产生。
pub(crate) enum Receipt {
    Native(Value),
    Bound(Option<Admission>),
}
pub(crate) struct Admission {
    pub accepted: bool,
    pub turn_id: Option<String>,
}

#[async_trait::async_trait(?Send)]
pub(crate) trait AgentAdapter {
    fn probe(&self, session: &Session, project: &str) -> Result<Flags>;
    async fn open(&self, session: &mut Session, call: Call<'_>) -> Result<Receipt>;
    async fn list_models(
        &self,
        session: &Session,
        project: &str,
        query: &PageQuery,
    ) -> Result<ModelPage>;
    async fn submit(&self, session: &mut Session, call: Call<'_>) -> Result<Receipt>;
    async fn events(&self, session: &mut Session, call: Call<'_>) -> Result<Value>;
    async fn decide(&self, session: &mut Session, call: Call<'_>) -> Result<Receipt>;
    async fn interrupt(&self, session: &mut Session, call: Call<'_>) -> Result<Receipt>;
    async fn reconcile(
        &self,
        session: &Session,
        project: &str,
        binding: Option<&Binding>,
        record: &Value,
    ) -> Result<Receipt>;
    fn drain(&self, session: &mut Session, call: Call<'_>) -> Result<Value>;
}

impl Session {
    pub(super) fn adapter(&self, id: &str) -> Result<Rc<dyn AgentAdapter>> {
        if id == CORE {
            return Ok(Rc::new(NativeCoreAdapter));
        }
        #[cfg(test)]
        if let Some(adapter) = self.host.gateway.adapters.borrow().get(id) {
            return Ok(adapter.clone());
        }
        Err(crate::wire::staged_error(
            "CAPABILITY_UNAVAILABLE",
            "backendId",
            "Backend is not configured",
            None,
            false,
        ))
    }

    pub(crate) fn effective(
        &self,
        project: &str,
        id: &str,
        adapter: &dyn AgentAdapter,
    ) -> Result<SessionCapabilities> {
        self.authorize(Some(project), "observe")?;
        let mut flags = adapter.probe(self, project)?;
        let allowed = |cap| self.authorize(Some(project), cap).is_ok();
        let healthy = !self
            .host
            .degraded_project_ids()
            .contains(&self.project_id(project)?);
        let submit = allowed("submit") && healthy;
        flags.resume &= healthy;
        flags.receipt_lookup &= healthy;
        flags.cancel &= allowed("interrupt");
        flags.approval &= healthy && allowed("answer");
        flags.tools &= submit;
        flags.attachments &= submit && self.gui_write;
        flags.watch &= self.gui_read;
        flags.model_params &= submit;
        flags.browser &= submit
            && !self.host.browsers().router.disabled()
            && self.host.browsers().client(&self.connection).is_some();
        flags.terminal &=
            healthy && self.local && self.browser_device.is_none() && allowed("manage");
        flags.tasks &= allowed("pauseTask");
        let revision = digest(&serde_json::to_vec(&(
            project,
            id,
            &self.generation,
            &self.grant["revision"],
            &flags,
        ))?);
        Ok(SessionCapabilities {
            backend_id: id.into(),
            capabilities_revision: revision,
            degraded_reason: (!flags.resume).then(|| "RESUME_UNAVAILABLE".into()),
            capabilities: flags,
        })
    }

    pub(super) async fn catalog_page(&self, project: &str, request: &Value) -> Result<Value> {
        ensure!(self.catalog_v1, "CAPABILITY_UNAVAILABLE");
        ensure!(
            exact(&request["context"], &["projectId"]) && request.get("commandId").is_none(),
            "INVALID_PARAMS"
        );
        let query: PageQuery =
            serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
        let id = query.backend_id.as_deref().unwrap_or(CORE);
        ensure!(!id.is_empty(), "INVALID_PARAMS");
        let adapter = self.adapter(id)?;
        let page = adapter.list_models(self, project, &query).await?;
        self.authorize(Some(project), "observe")?;
        ensure!(
            page.project_id == project && page.backend_id == id,
            "TARGET_CHANGED"
        );
        ensure!(
            serde_json::to_vec(&page)?.len() <= crate::wire::MAX_FRAME - 4096,
            "LIMIT_EXCEEDED"
        );
        Ok(serde_json::to_value(page)?)
    }

    pub(super) fn paginate(
        &self,
        query: &PageQuery,
        mut page: ModelPage,
        items: Vec<ModelSummary>,
    ) -> Result<ModelPage> {
        let limit = query
            .max_bytes
            .unwrap_or(128 * 1024)
            .min((crate::wire::MAX_FRAME - 4096) as u64) as usize;
        ensure!(limit > 0, "INVALID_PARAMS");
        // 仅签发摘要，不将授权信息或内部配置写入可解码的游标。
        page.catalog_revision = digest(&serde_json::to_vec(&(
            &page,
            &items,
            &self.host_peer,
            &self.peer,
            &self.generation,
            &self.grant["revision"],
            &self.browser_device,
        ))?);
        let revision = &page.catalog_revision;
        ensure!(
            query
                .catalog_revision
                .as_ref()
                .is_none_or(|v| v == revision),
            "TARGET_CHANGED"
        );
        let offset = self.offset(query.cursor.as_ref().map(|v| json!(v)).as_ref(), revision)?;
        ensure!(offset <= items.len(), "TARGET_CHANGED");
        let mut bytes = serde_json::to_vec(&page)?.len();
        let total = items.len();
        for (index, item) in items.into_iter().enumerate().skip(offset) {
            let next = (index + 1 < total)
                .then(|| self.seal(revision.clone(), index + 1))
                .transpose()?;
            let size = serde_json::to_vec(&item)?.len() + usize::from(!page.models.is_empty());
            if bytes
                + size
                + next
                    .as_ref()
                    .map_or(0, |token| token.len() + r#","nextCursor":"""#.len())
                > limit
            {
                if page.models.is_empty() {
                    return Err(crate::wire::staged_error(
                        "LIMIT_EXCEEDED",
                        "models",
                        "Model summary exceeds page budget",
                        Some(format!("models[{index}]")),
                        false,
                    ));
                }
                break;
            }
            bytes += size;
            page.models.push(item);
            page.next_cursor = next;
        }
        ensure!(serde_json::to_vec(&page)?.len() <= limit, "LIMIT_EXCEEDED");
        Ok(page)
    }
}
