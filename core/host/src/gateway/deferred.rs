//! 延迟发送只冻结输入。连接退出后由 Host 重新核对主体、工作树与执行权。
use super::*;
use crate::journal::deferred::{Action, Completion, Fence, Input, Key, Phase, Row, Target};
use crate::server::{library_store, worktree_catalog};
use areal_local_service::storage;
use areal_protocol::host::{
    RemoteCommandCancelParams,
    RemoteSessionCreateFirstMessageOptionsFieldPermissionPreset as Preset,
    RemoteSessionSendDeferredParams,
};
use std::os::unix::fs::MetadataExt;
use uuid::Uuid;

#[path = "deferred_dispatch.rs"]
mod dispatch;

fn principal(owner: &str, source: &str, peer: &str) -> String {
    format!(
        "{}:{peer}",
        storage::digest(&serde_json::to_vec(&(owner, source)).unwrap())
    )
}
struct Authority {
    logical: String,
    source: String,
    revision: u64,
    local: bool,
}
impl Host {
    // 提交权限始终必需。浏览器的授权版本固定为 0，不能用版本相同替代实时权限检查。
    fn deferred_submit_authority(
        &self,
        key: &Key,
        project: &str,
        params: &RemoteSessionSendDeferredParams,
    ) -> Result<Authority> {
        let auth = self.deferred_authority(key, project, "submit")?;
        match params.options.as_ref().map(|o| &o.permission_preset) {
            None | Some(Preset::Value1) => {}
            // fullAccess 允许管理者直接授权，autoReview 始终要求审批权。
            Some(Preset::Value3) if self.deferred_authority(key, project, "manage").is_ok() => {}
            Some(Preset::Value2 | Preset::Value3) => {
                self.deferred_authority(key, project, "answer")?;
            }
        }
        Ok(auth)
    }

    fn deferred_authority(&self, key: &Key, project: &str, capability: &str) -> Result<Authority> {
        let peer = key.principal.split_once(':').context("FORBIDDEN")?.1;
        if key.principal == principal(&self.identity.host_id, "", peer) {
            if let Some(device) = peer.strip_prefix("browser-") {
                ensure!(
                    self.loopback.browser_permits(device, capability),
                    "FORBIDDEN"
                );
            } else {
                ensure!(peer == LOCAL_PEER, "FORBIDDEN");
            }
            let source = self
                .gateway
                .workbench
                .active_source()
                .or(self.registry.native_owner()?)
                .unwrap_or_else(|| "host".into());
            return Ok(Authority {
                logical: project.into(),
                source,
                revision: 0,
                local: true,
            });
        }
        let snapshot = self.remote.snapshot(&self.registry)?;
        let config = &snapshot["config"];
        ensure!(
            config["enabled"] == true || config["directEnabled"] == true,
            "FORBIDDEN"
        );
        let source = text(&snapshot, "sourceId")?;
        let owner = wire::Identity::from_base64(text(config, "identity")?)?
            .peer()
            .to_string();
        ensure!(
            key.principal == principal(&owner, source, peer),
            "FORBIDDEN"
        );
        let grant = gateway_owner::grant(config, peer).context("FORBIDDEN")?;
        ensure!(
            gateway_owner::grant_allows_project(&grant, project)
                && grant["capabilities"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|c| c == capability)),
            "FORBIDDEN"
        );
        let logical = gateway_owner::push::bindings(self, source)?
            .into_iter()
            .find(|(_, alias)| alias == project)
            .context("FORBIDDEN")?
            .0;
        Ok(Authority {
            logical,
            source: source.to_owned(),
            revision: grant["revision"].as_u64().context("FORBIDDEN")?,
            local: false,
        })
    }

    fn registration_digest(&self, auth: &Authority, key: &Key) -> Result<String> {
        let registration = |id: &str| -> Result<Value> {
            let slots = self.slots.borrow();
            let reg = &slots.get(id).context("TARGET_CHANGED")?.registration;
            ensure!(
                reg.project_id == id
                    && !matches!(reg.source, crate::ProjectSource::InternalGlobal { .. }),
                "TARGET_CHANGED"
            );
            let dir = std::fs::metadata(&reg.workspace).context("TARGET_CHANGED")?;
            ensure!(dir.is_dir(), "TARGET_CHANGED");
            Ok(json!([reg, dir.dev(), dir.ino()]))
        };
        let execution = &key.execution_project_id;
        let logical = registration(&auth.logical)?;
        let target = registration(execution)?;
        let home = library_store::source_home(self, &auth.source)?;
        let mut binding = Value::Null;
        if home.join("projects.json").try_exists()? || execution != &auth.logical {
            let parent = workbench_route::backend_project_alias(self, &auth.source, &auth.logical)?;
            let child = workbench_route::backend_project_alias(self, &auth.source, execution)?;
            let rows = worktree_catalog::saved_projects(&home)?;
            let row = rows.iter().find(|row| row["id"] == child);
            if parent != child {
                ensure!(
                    row.is_some_and(
                        |r| r["logicalProjectId"] == parent && r["root"] == target[0]["workspace"]
                    ),
                    "TARGET_CHANGED"
                );
            }
            if let Some(row) = row {
                binding = json!([
                    row["id"],
                    row["root"],
                    row["logicalProjectId"],
                    row["worktreeRequestId"]
                ]);
            }
        }
        Ok(storage::digest(&serde_json::to_vec(&(
            logical, target, binding,
        ))?))
    }
    async fn check_thread_binding(&self, auth: &Authority, key: &Key) -> Result<()> {
        let home = library_store::source_home(self, &auth.source)?;
        if !home.join("projects.json").try_exists()? {
            ensure!(auth.logical == key.execution_project_id, "TARGET_CHANGED");
            return Ok(());
        }
        let parent = workbench_route::backend_project_alias(self, &auth.source, &auth.logical)?;
        let child =
            workbench_route::backend_project_alias(self, &auth.source, &key.execution_project_id)?;
        let rows = worktree_catalog::saved_projects(&home)?;
        if parent != child || rows.iter().any(|r| r["id"] == parent) {
            let bound =
                worktree_catalog::thread_project(self, &auth.source, &parent, &key.thread_id)
                    .await?;
            ensure!(bound == child, "TARGET_CHANGED");
        }
        Ok(())
    }
}

impl Session {
    pub(super) fn deferred_principal(&self) -> String {
        principal(&self.host_peer, &self.source_id, &self.peer)
    }
    pub(super) async fn deferred_request(&self, project: &str, request: &Value) -> Result<Value> {
        self.authorize(Some(project), "submit")?;
        let execution = self.host.execution()?;
        let ctx = &request["context"];
        ensure!(
            exact(
                ctx,
                &[
                    "projectId",
                    "gatewayGeneration",
                    "grantRevision",
                    "serviceGeneration"
                ]
            ) && ctx.get("serviceGeneration").is_none_or(Value::is_string),
            "INVALID_PARAMS"
        );
        ensure!(
            ctx.get("gatewayGeneration")
                .is_none_or(|v| v == &self.generation)
                && ctx
                    .get("grantRevision")
                    .is_none_or(|v| v == &self.grant["revision"]),
            "RESYNC_REQUIRED"
        );
        let command = text(request, "commandId")?;
        ensure!(command.len() == 36, "INVALID_PARAMS");
        let command_id = Uuid::parse_str(command).context("INVALID_PARAMS")?;
        let principal = self.deferred_principal();
        if request["method"] == "command.cancel" {
            let params: RemoteCommandCancelParams =
                serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
            let row = self
                .host
                .journal
                .deferred_find(&principal, project, command_id)
                .await?
                .context("NOT_FOUND")?;
            ensure!(
                row.key.thread_id == params.thread_id
                    && row.key.execution_project_id == params.execution_project_id,
                "NOT_FOUND"
            );
            self.authorize(Some(project), "submit")?;
            let host = self.host.clone();
            let result = tokio::task::spawn_local(async move {
                let _execution = execution;
                let (row, forward) = host.journal.cancel_deferred(&row.key).await?;
                host.changed();
                if forward {
                    host.forward_deferred_cancel(&row);
                } else if matches!(row.phase,Phase::Cancelled) {
                    host.advance_deferred(&row.key);
                }
                let outcome = match row.phase {
                    Phase::Cancelled => "cancelled",
                    Phase::Dispatching => "cancelRequested",
                    Phase::Unknown => "unknown",
                    Phase::Accepted { .. } => "accepted",
                    Phase::Rejected { .. } => "rejected",
                    _ => anyhow::bail!("INVALID_RESPONSE"),
                };
                Ok(json!({"commandId":command_id,"receiptSequence":row.receipt_sequence,"outcome":outcome}))
            }).await??;
            self.authorize(Some(project), "submit")?;
            return Ok(result);
        }
        let params: RemoteSessionSendDeferredParams =
            serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
        let key = Key {
            principal,
            command_id,
            execution_project_id: params.execution_project_id.clone(),
            thread_id: params.thread_id.clone(),
        };
        let auth = self
            .host
            .deferred_submit_authority(&key, project, &params)?;
        let registration_digest = self.host.registration_digest(&auth, &key)?;
        self.host
            .check_thread_binding(&auth, &key)
            .await
            .context("TARGET_CHANGED")?;
        self.authorize(Some(project), "submit")?;
        self.host.admission()?;
        worktree_catalog::domain::allow_send(
            &self.host,
            &params.execution_project_id,
            &params.thread_id,
        )?;
        let input = Input {
            logical_project_id: project.into(),
            source: auth.source,
            grant_revision: auth.revision,
            registration_digest,
            params,
        };
        let host = self.host.clone();
        // 客户端丢失响应也不能截断落盘后的唤醒。
        let row = tokio::task::spawn_local(async move {
            let _execution = execution;
            // 线程绑定查询和任务交接期间，设备的权限可能已被收回。
            if input.params.options.is_some() {
                let current =
                    host.deferred_submit_authority(&key, &input.logical_project_id, &input.params)?;
                ensure!(
                    current.revision == input.grant_revision && current.source == input.source,
                    "FORBIDDEN"
                );
            }
            let row = host
                .journal
                .deferred(&key, Action::Submit(Box::new(input)))
                .await?;
            if matches!(row.phase, Phase::Stored) {
                host.advance_deferred(&key);
            }
            Ok::<_, anyhow::Error>(row)
        })
        .await??;
        self.authorize(Some(project), "submit")?;
        Ok(serde_json::to_value(row.receipt()?)?)
    }
    pub(super) async fn read_deferred(
        &self,
        project: &str,
        command: Uuid,
    ) -> Result<Option<Value>> {
        let Some(mut row) = self
            .host
            .journal
            .deferred_find(&self.deferred_principal(), project, command)
            .await?
        else {
            return Ok(None);
        };
        self.authorize(Some(project), "submit")?;
        if matches!(row.phase, Phase::Unknown) {
            self.host.reconcile_deferred(&row).await;
            row = self.host.journal.deferred(&row.key, Action::Read).await?;
            self.authorize(Some(project), "submit")?;
        }
        Ok(Some(serde_json::to_value(row.receipt()?)?))
    }
}
