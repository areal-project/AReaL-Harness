//! 每用户共享 Host。客户端发现与项目激活不承载 Core 执行或生命期。

fn log_timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

// 仅限定本 crate 的 stderr 诊断。保留原有消息和字段，不影响 stdout 协议。
macro_rules! eprintln {
    ($($arg:tt)*) => {
        std::eprintln!("{} {}", $crate::log_timestamp(), format_args!($($arg)*))
    };
}

mod activity;
mod auth_binding;
mod browser_auth;
mod builtin_skills;
mod client;
mod convergence;
pub use convergence::{check_installed_home, converge_spaces};
#[cfg(target_os = "macos")]
mod credential_io;
#[cfg(target_os = "macos")]
pub use credential_io::run as run_credential_io;
pub mod diagnostics;
mod domain_store;
pub mod domains;
mod fault_events;
mod gateway;
mod history_snapshot;
mod host_db;
mod journal;
mod records;
pub use history_snapshot::{HistorySnapshot, read_history_snapshot};
mod file_inputs;
mod launch;
pub mod lifecycle;
mod local_relay;
mod workbench_owner;
pub use workbench_owner::{
    CredentialBinding, OfflineBindings, setup_shared_config, setup_versions,
};
mod network;
mod publication;
mod read_errors;
mod remote_state;
mod schedule_admission;
mod schedule_resources;
pub mod schedule_store;
mod server;
pub use server::lifecycle_v2::offline::{offline_status, repair};
mod service;
mod service_run;
mod shell;
mod staged_runtime;
pub use staged_runtime::{
    StageLaunch, prepare_staged_runtime, runtime_gc_preview, seal_host_runtime, stage_host_launch,
    stage_update, verify_runtime,
};
mod subscription;
mod vault;
mod wire;
// Frozen CLI import path for the offline migration command.
use areal_local_service::LocalArgs;
use areal_protocol::service::Service;
pub use client::{Client, Subscription};
pub use host_db::offline as workbench_cutover;
pub use launch::ResolveProject;
pub use schedule_resources::SchedulePreparation;
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use server::updates::handoff::capture_upgrade_handoff;
pub use server::updates::recover_pointer;
pub use server::{
    HostExit, RunOptions, completed_stop, run, run_desktop, run_managed, settled_refusal,
};
pub use service::ServiceInstallation;
pub use service_run::{
    offline_service_status, wait_released, wait_released_for, wait_released_for_stop,
};
use std::{collections::BTreeMap, path::PathBuf};

pub const VERSION: u32 = 1;
pub const CAPABILITIES: &[&str] = &[
    "projects",
    "stopOperations",
    "runtimeDrainV1",
    "stopStateV1",
    "subscriptions",
    "legacyMigration",
    "submissionJournal",
    "credentialVault",
    "credentialVaultNoninteractiveV1",
    "remoteState",
    "remoteGatewayV1",
    "subscriptionOwnerV1",
    "activity",
    "idleReleaseV1",
    "scheduledActivation",
    "scheduledPreparation",
    "powerV1",
    "updates",
    "workbenchUtilities",
    "botsV1",
    "diagnosticsV1",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Activity {
    pub complete: bool,
    pub projects: Vec<ProjectActivity>,
    pub total_active_tasks: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectActivity {
    Observed {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "activeTasks")]
        active_tasks: u64,
        #[serde(rename = "activeTurns")]
        active_turns: u64,
        #[serde(rename = "activeGoals")]
        active_goals: u64,
        #[serde(rename = "pendingQueueItems")]
        pending_queue_items: u64,
        #[serde(rename = "idleAllowed")]
        idle_allowed: bool,
    },
    Unavailable {
        #[serde(rename = "projectId")]
        project_id: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostIdentity {
    pub version: u32,
    pub host_id: String,
    pub generation: String,
    pub socket_path: PathBuf,
    pub auth_file: PathBuf,
    pub pid: u32,
    pub executable_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_digest: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectSource {
    // 只由 Host 内部构造。公开的项目注册、迁移和序列化均不得接纳该来源。
    #[serde(skip)]
    InternalGlobal {
        task_id: String,
    },
    Cli,
    Gui {
        profile: PathBuf,
        #[serde(rename = "legacyProjectId")]
        legacy_project_id: String,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectRegistration {
    pub project_id: String,
    pub workspace: PathBuf,
    pub data_dir: PathBuf,
    pub source: ProjectSource,
    pub default_binding: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectStatus {
    pub registration: ProjectRegistration,
    #[serde(default)]
    pub uses_shared_model_config: bool,
    pub state: String,
    #[serde(default)]
    pub schedule_activation_suppressed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_activation_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<Service>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migration: Option<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostStatus {
    pub host_id: String,
    pub generation: String,
    pub state: String,
    pub projects: Vec<ProjectStatus>,
    pub restart_pending: bool,
    pub stop_intent: bool,
    pub capabilities: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenResult {
    pub project: ProjectStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<Service>,
}
impl OpenResult {
    pub fn service(&self) -> anyhow::Result<&Service> {
        self.service
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("project is {}", self.project.state))
    }
}

/// 只包含可持久化输入；秘密通过 ensure 的独立字段传递。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaunchInputs {
    pub workspace: PathBuf,
    pub cwd: PathBuf,
    pub config_home: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homedir: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_preparation: Option<SchedulePreparation>,
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    #[serde(default)]
    pub credential_names: Vec<String>,
    pub options: LocalArgs,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StopStrategy {
    IfIdle,
    Cancel,
}
impl StopStrategy {
    pub(crate) fn cancel(self) -> bool {
        matches!(self, Self::Cancel)
    }
}

// 旧停止准入记录可能先于完整目标快照落盘；只采用同一原操作的快照。
pub(crate) fn restore_host_stop(receipt: Value, snapshot: Option<Value>) -> Value {
    if receipt["method"] != "host.stop" || receipt["projects"].is_array() {
        return receipt;
    }
    let Some(mut snapshot) = snapshot else {
        return receipt;
    };
    if ["version", "requestId", "hostId", "generation"]
        .iter()
        .any(|key| receipt[*key].is_null() || receipt[*key] != snapshot[*key])
        || !snapshot["projects"].is_array()
        || !matches!(snapshot["strategy"].as_str(), Some("ifIdle" | "cancel"))
    {
        return receipt;
    }
    if snapshot["projects"].as_array().unwrap().is_empty() {
        snapshot["preparationPending"] = serde_json::json!(true);
    }
    snapshot
}

pub fn operation_offline(
    home: &std::path::Path,
    request_id: &str,
) -> anyhow::Result<Option<Value>> {
    wire::request_id(request_id)?;
    let record: Option<Value> = records::optional(&wire::operation_path(home, request_id))?;
    if let Some(record) = record {
        anyhow::ensure!(
            record["receipt"]["requestId"] == request_id,
            wire::error("readError", "foreign operation")
        );
        if record["receipt"]["method"] == "project.runtimeDrain" {
            return server::runtime_drain::offline(home, request_id, record).map(Some);
        }
        let snapshot = if record["receipt"]["method"] == "host.stop"
            && !record["receipt"]["projects"].is_array()
            && !areal_local_service::inventory::tracked(home)?
        {
            areal_local_service::storage::read_optional(&home.join("host/stop.json"))?
        } else {
            None
        };
        let mut receipt = restore_host_stop(record["receipt"].clone(), snapshot);
        if receipt["projects"].is_array()
            && record["evidence"].get("retirementPending").is_none()
            && areal_local_service::storage::read_optional::<String>(
                &home.join("host/identity.json"),
            )?
            .is_some_and(|id| receipt["hostId"] == id)
        {
            server::observe_stop_children(home, &mut receipt)?;
        }
        return Ok(Some(receipt));
    }
    if let Some(receipt) = workbench_owner::WorkbenchOwner::operation_offline(home, request_id)? {
        return Ok(Some(receipt));
    }
    if let Some(receipt) = journal::Journal::operation_offline(home, request_id)? {
        return Ok(Some(receipt));
    }
    if let Some(receipt) = vault::Vault::operation_offline(home, request_id)? {
        return Ok(Some(receipt));
    }
    remote_state::RemoteState::operation_offline(home, request_id)
}

/// Generates or `--check`-verifies deterministic per-domain TypeScript contracts (`G2`).
pub fn sync_domain_contracts(
    out_dir: &std::path::Path,
    check_only: bool,
) -> anyhow::Result<Vec<PathBuf>> {
    domain_store::sync_domain_contracts_dir(domains::REGISTERED_DOMAINS, out_dir, check_only)
}

/// 探测只用于区分尚未发布和可启动，最终准入仍由 run 持锁完成。
pub async fn launch_available(home: &std::path::Path) -> anyhow::Result<bool> {
    let home = areal_local_service::storage::prepare_host_home(home)?;
    Ok(service_run::acquire_host_lock(&home, false)
        .await?
        .is_some())
}

#[cfg(test)]
mod tests {
    #[test]
    fn stop_snapshot_recovery_requires_all_original_identity_fields() {
        let receipt = serde_json::json!({"version":1,"method":"host.stop","requestId":"request","hostId":"host","generation":"generation","state":"acceptedPending"});
        let snapshot = serde_json::json!({"version":1,"requestId":"request","hostId":"host","generation":"generation","strategy":"cancel","projects":[],"state":"acceptedPending"});
        assert_eq!(
            super::restore_host_stop(receipt.clone(), Some(snapshot.clone()))["preparationPending"],
            true
        );
        for key in ["version", "requestId", "hostId", "generation"] {
            let mut other = snapshot.clone();
            other[key] = serde_json::json!("other");
            assert_eq!(
                super::restore_host_stop(receipt.clone(), Some(other)),
                receipt
            );
        }
        assert_eq!(super::restore_host_stop(receipt.clone(), None), receipt);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn missing_offline_operation_does_not_initialize_host_storage() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("not-created");
        assert!(super::Client::connect_at(home.clone()).await.is_err());
        assert_eq!(
            super::operation_offline(&home, &uuid::Uuid::new_v4().to_string()).unwrap(),
            None
        );
        assert!(!home.exists());
    }
}
