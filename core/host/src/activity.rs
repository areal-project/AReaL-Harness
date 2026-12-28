use crate::{ProjectActivity, ProjectRegistration};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use areal_protocol::service::{Owner, Service, State, VERSION};
use fs2::FileExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

pub(crate) async fn observe(
    home: &Path,
    registration: &ProjectRegistration,
    owner: &Owner,
    supervised: bool,
    known_service: Option<&Service>,
) -> Result<ProjectActivity> {
    let instance = &storage::digest(registration.data_dir.as_os_str().as_encoded_bytes())[..24];
    let directory = storage::registry(home, instance)?;
    let _startup = existing_lock(&directory.join("start.lock")).context("lifecycleLock")?;
    let record: Option<Service> = storage::read_optional(&directory.join("service.json"))?;
    let Some(service) = record else {
        ensure!(
            !supervised && known_service.is_none(),
            "known service record is missing"
        );
        let launch_inputs = home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()))
            .join("inputs.json");
        if areal_local_service::inventory::tracked(home)? {
            let inv = areal_local_service::inventory::load(home)?;
            inv.verify_registration(&json!(registration))
                .context("previous activation has no service record")?;
            if let Some(inputs) = storage::read_optional::<crate::LaunchInputs>(&launch_inputs)
                .context("previous activation has no service record")?
            {
                crate::launch::validate(&inputs, registration)
                    .context("previous activation has no service record")?;
                // 切换重写的输入明确记录了新数据目录，尚未启动的服务没有描述文件。
                ensure!(
                    inputs.options.data_dir.as_ref() == Some(&registration.data_dir)
                        || crate::launch::preparation_only(home, registration)?
                        || !registration.workspace.try_exists()?,
                    "previous activation has no service record"
                );
            }
            let _service = existing_lock(&registration.data_dir.join("service.lock"))?
                .context("missing service lock")?;
            let _owner = existing_lock(&registration.data_dir.join("owner.lock"))?
                .context("missing owner lock")?;
            return Ok(idle(&registration.project_id));
        }
        ensure!(
            storage::read_optional::<Value>(&launch_inputs)?.is_none()
                || crate::launch::preparation_only(home, registration)?,
            "previous activation has no service record"
        );
        let _service = existing_lock(&registration.data_dir.join("service.lock"))?;
        let _store = existing_lock(&registration.data_dir.join("owner.lock"))?;
        return Ok(idle(&registration.project_id));
    };
    ensure!(
        service.identity.service_id == instance
            && service.identity.protocol_version == VERSION
            && service.identity.data_dir == registration.data_dir
            && service.identity.workspace == registration.workspace,
        "service does not match the registered project"
    );
    storage::validate_service_directory(&service, instance)?;
    if storage::project_locks(&registration.data_dir)? == storage::ProjectLocks::Free {
        return Ok(idle(&registration.project_id));
    }
    ensure!(
        service.state == State::Ready && supervised && service.owner.as_ref() == Some(owner),
        "project has no current supervised Core"
    );
    areal_local_service::probe(&service)
        .await
        .context("coreProbe")?;
    let status = areal_local_service::rpc(&service, "areal/server/status", json!({}))
        .await
        .context("coreActivity")?;
    let current: Service = storage::read(&directory.join("service.json"))?;
    ensure!(
        current.identity == service.identity
            && current.owner == service.owner
            && current.state == State::Ready,
        "service changed during observation"
    );
    counts(&registration.project_id, status).context("coreActivityResponse")
}

pub(crate) fn failure_stage(error: &anyhow::Error) -> &'static str {
    [
        "lifecycleLock",
        "coreProbe",
        "coreActivity",
        "coreActivityResponse",
    ]
    .into_iter()
    .find(|stage| error.chain().any(|cause| cause.to_string() == *stage))
    .unwrap_or("serviceEvidence")
}

/// 返回不含路径与敏感信息的静态子原因，便于定位 `serviceEvidence` 等不可用来源。
pub(crate) fn failure_reason(error: &anyhow::Error) -> &'static str {
    let checks = [
        ("known service record is missing", "missingServiceRecord"),
        (
            "previous activation has no service record",
            "unregisteredLaunchInputs",
        ),
        (
            "service does not match the registered project",
            "serviceIdentityMismatch",
        ),
        ("project has no current supervised Core", "unsupervisedCore"),
        (
            "service changed during observation",
            "serviceChangedDuringObservation",
        ),
        ("project lifecycle is busy", "lockHeld"),
        ("invalid lifecycle lock", "invalidLifecycleLock"),
        (
            "unsupported lifecycle assessment version",
            "unsupportedAssessmentVersion",
        ),
    ];
    for cause in error.chain() {
        let text = cause.to_string();
        if let Some((_, label)) = checks.iter().find(|(needle, _)| text.contains(needle)) {
            return label;
        }
    }
    "other"
}

fn existing_lock(path: &Path) -> Result<Option<File>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.uid() == unsafe { libc::geteuid() },
        "invalid lifecycle lock"
    );
    FileExt::try_lock_shared(&file).context("project lifecycle is busy")?;
    storage::check_lock_identity(&file, path)?;
    Ok(Some(file))
}

pub(crate) fn with_deferred(mut activity: ProjectActivity, pending: bool) -> ProjectActivity {
    if pending && let ProjectActivity::Observed { idle_allowed, .. } = &mut activity {
        *idle_allowed = false;
    }
    activity
}

pub(crate) fn idle_allowed(activity: &ProjectActivity) -> bool {
    matches!(
        activity,
        ProjectActivity::Observed {
            active_tasks: 0,
            active_turns: 0,
            active_goals: 0,
            pending_queue_items: 0,
            idle_allowed: true,
            ..
        }
    )
}

fn idle(project_id: &str) -> ProjectActivity {
    ProjectActivity::Observed {
        project_id: project_id.into(),
        active_tasks: 0,
        active_turns: 0,
        active_goals: 0,
        pending_queue_items: 0,
        idle_allowed: true,
    }
}

fn counts(project_id: &str, status: Value) -> Result<ProjectActivity> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Status {
        active_tasks: u64,
        active_turns: Vec<Value>,
        active_goals: Vec<Value>,
        pending_queue_items: u64,
        lifecycle: Lifecycle,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Lifecycle {
        version: u32,
        if_idle: Assessment,
    }
    #[derive(Deserialize)]
    struct Assessment {
        allowed: bool,
    }
    let status: Status = serde_json::from_value(status)?;
    ensure!(
        status.lifecycle.version == VERSION,
        "unsupported lifecycle assessment version"
    );
    Ok(ProjectActivity::Observed {
        project_id: project_id.into(),
        active_tasks: status.active_tasks,
        active_turns: status.active_turns.len() as u64,
        active_goals: status.active_goals.len() as u64,
        pending_queue_items: status.pending_queue_items,
        idle_allowed: status.lifecycle.if_idle.allowed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_counts_preserve_task_count_and_core_idle_assessment() {
        let status = json!({"activeTasks":2,"activeTurns":[{},{}],"activeGoals":[{}],"pendingQueueItems":3,"lifecycle":{"version":1,"ifIdle":{"allowed":false}},"unknownField":"ignored"});
        assert_eq!(
            counts("project", status.clone()).unwrap(),
            ProjectActivity::Observed {
                project_id: "project".into(),
                active_tasks: 2,
                active_turns: 2,
                active_goals: 1,
                pending_queue_items: 3,
                idle_allowed: false
            }
        );
        for path in [
            "activeTasks",
            "activeTurns",
            "activeGoals",
            "pendingQueueItems",
            "lifecycle",
        ] {
            let mut missing = status.clone();
            missing.as_object_mut().unwrap().remove(path);
            assert!(counts("project", missing).is_err(), "{path}");
        }
        for version in [Value::Null, json!(0), json!(2), json!("1")] {
            let mut unsupported = status.clone();
            unsupported["lifecycle"]["version"] = version;
            assert!(counts("project", unsupported).is_err());
        }
        let resources_busy = json!({"activeTasks":0,"activeTurns":[],"activeGoals":[],"pendingQueueItems":0,"lifecycle":{"version":1,"ifIdle":{"allowed":false}}});
        assert_eq!(
            counts("project", resources_busy).unwrap(),
            ProjectActivity::Observed {
                project_id: "project".into(),
                active_tasks: 0,
                active_turns: 0,
                active_goals: 0,
                pending_queue_items: 0,
                idle_allowed: false
            }
        );
    }

    #[test]
    fn failure_reason_classifies_known_service_evidence_causes() {
        assert_eq!(
            failure_reason(&anyhow::anyhow!("project has no current supervised Core")),
            "unsupervisedCore"
        );
        assert_eq!(
            failure_reason(&anyhow::anyhow!("project lifecycle is busy").context("lifecycleLock")),
            "lockHeld"
        );
        assert_eq!(
            failure_reason(&anyhow::anyhow!(
                "previous activation has no service record"
            )),
            "unregisteredLaunchInputs"
        );
        assert_eq!(failure_reason(&anyhow::anyhow!("unexpected io")), "other");
    }
}
