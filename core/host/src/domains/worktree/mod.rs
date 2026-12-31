//! Closed wire types. Neither filesystem paths nor arbitrary scripts are accepted from clients.
use super::{DomainHandlerError, schema::*};
use serde_json::Value;

crate::domain_struct! { pub struct WorktreeEmpty {
} }

crate::domain_struct! { pub struct WorktreeEnvironment {
    #[wire("id")] pub id: String,
    #[wire("name")] pub name: String,
    #[wire("hasSetup")] pub has_setup: bool,
} }

crate::domain_struct! { pub struct WorktreeOptions {
    #[wire("defaultBranch")] pub default_branch: String,
    #[wire("branches")] pub branches: Vec<String>,
    #[wire("environments")] pub environments: Vec<WorktreeEnvironment>,
} }

crate::domain_struct! { pub struct WorktreeKey {
    #[wire("worktreeId")] pub worktree_id: String,
} }

crate::domain_struct! { pub struct WorktreeModel {
    #[wire("providerId")] pub provider_id: String,
    #[wire("modelId")] pub model_id: String,
} }

crate::domain_struct! { pub struct WorktreeAllocate {
    #[wire("model")] pub model: Option<WorktreeModel>,
    #[wire("reasoningEffort")] pub reasoning_effort: Option<String>,
    #[wire("serviceTier")] pub service_tier: Option<String>,
    #[wire("permissionPreset")] pub permission_preset: Option<String>,
    #[wire("readOnly")] pub read_only: Option<bool>,
    #[wire("appendInstructions")] pub append_instructions: Option<String>,
    #[wire("baseBranch")] pub base_branch: String,
    #[wire("environmentId")] pub environment_id: Option<String>,
    #[wire("firstMessage")] pub first_message: String,
    #[wire("sendId")] pub send_id: String,
    #[wire("continuedFrom")] pub continued_from: Option<String>,
} }

crate::domain_struct! { pub struct WorktreeLand {
    #[wire("worktreeId")] pub worktree_id: String,
    #[wire("expectedOid")] pub expected_oid: String,
    #[wire("targetBranch")] pub target_branch: String,
    #[wire("strategy")] pub strategy: String,
} }

crate::domain_struct! { pub struct WorktreeRelease {
    #[wire("worktreeId")] pub worktree_id: String,
    #[wire("confirmPermanentLoss")] pub confirm_permanent_loss: bool,
} }

crate::domain_struct! { pub struct WorktreeItem {
    #[wire("worktreeId")] pub worktree_id: String,
    #[wire("branchName")] pub branch_name: String,
    #[wire("baseRef")] pub base_ref: Option<String>,
    #[wire("baseCommit")] pub base_commit: String,
    #[wire("executionProjectId")] pub execution_project_id: Option<String>,
    #[wire("threadId")] pub thread_id: Option<String>,
    #[wire("setupState")] pub setup_state: String,
    #[wire("setupOutputTail")] pub setup_output_tail: Option<String>,
    #[wire("queued")] pub queued: bool,
    #[wire("lifecycleState")] pub lifecycle_state: String,
    #[wire("landedState")] pub landed_state: String,
    #[wire("landedSourceHead")] pub landed_source_head: Option<String>,
    #[wire("continuedFrom")] pub continued_from: Option<String>,
} }

crate::domain_struct! { pub struct WorktreeList {
    #[wire("worktrees")] pub worktrees: Vec<WorktreeItem>,
    #[wire("revision")] pub revision: u32,
} }

crate::domain_struct! { pub struct WorktreeDiffParams {
    #[wire("worktreeId")] pub worktree_id: String,
    #[wire("targetBranch")] pub target_branch: Option<String>,
} }

crate::domain_struct! { pub struct WorktreeDiff {
    #[wire("headCommit")] pub head_commit: String,
    #[wire("safeDiff")] pub safe_diff: String,
    #[wire("patchBytes")] pub patch_bytes: Option<String>,
    #[wire("untracked")] pub untracked: Vec<String>,
    #[wire("dirty")] pub dirty: bool,
    #[wire("precheck")] pub precheck: String,
} }

crate::domain_struct! { pub struct WorktreeSnapshot {
    #[wire("snapshotId")] pub snapshot_id: String,
    #[wire("baseCommit")] pub base_commit: String,
    #[wire("headCommit")] pub head_commit: String,
    #[wire("branchName")] pub branch_name: String,
    #[wire("patchBytes")] pub patch_bytes: Option<String>,
} }

crate::domain_struct! { pub struct WorktreeSnapshots {
    #[wire("snapshots")] pub snapshots: Vec<WorktreeSnapshot>,
} }

crate::domain_struct! { pub struct WorktreeResult {
    #[wire("executionProjectId")] pub execution_project_id: Option<String>,
    #[wire("worktreeId")] pub worktree_id: String,
    #[wire("threadId")] pub thread_id: Option<String>,
    #[wire("status")] pub status: String,
    #[wire("unsnapshottable")] pub unsnapshottable: Vec<String>,
    #[wire("landedSourceHead")] pub landed_source_head: Option<String>,
} }

const fn method(
    name: &'static str,
    wire_method: &'static str,
    kind: DomainMethodKind,
    params_type: &'static str,
    result_type: &'static str,
) -> DomainMethodSpec {
    let mutation = matches!(kind, DomainMethodKind::Mutation);
    let watch = matches!(kind, DomainMethodKind::Watch);
    DomainMethodSpec {
        domain: "worktree",
        name,
        wire_method,
        kind,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: if mutation {
            DomainGrant::NativeOwnerOnly
        } else {
            DomainGrant::Observe
        },
        surfaces: if mutation {
            &[DomainSurface::NativeDesktopLoopback]
        } else {
            DomainSurface::ALL
        },
        params_type,
        result_type,
        watch_delta_type: if watch { Some(result_type) } else { None },
        watch_replaceable: watch,
    }
}
pub const SPEC: DomainSpec = DomainSpec {
    domain: "worktree",
    ts_const_prefix: "WORKTREE",
    ts_interface_name: "WorktreeDomainContract",
    types: &[
        WorktreeEmpty::DECL,
        WorktreeEnvironment::DECL,
        WorktreeOptions::DECL,
        WorktreeKey::DECL,
        WorktreeModel::DECL,
        WorktreeAllocate::DECL,
        WorktreeLand::DECL,
        WorktreeRelease::DECL,
        WorktreeItem::DECL,
        WorktreeList::DECL,
        WorktreeDiffParams::DECL,
        WorktreeDiff::DECL,
        WorktreeSnapshot::DECL,
        WorktreeSnapshots::DECL,
        WorktreeResult::DECL,
    ],
    methods: &[
        method(
            "options",
            "domain.worktree.options",
            DomainMethodKind::Query,
            "WorktreeEmpty",
            "WorktreeOptions",
        ),
        method(
            "list",
            "domain.worktree.list",
            DomainMethodKind::Query,
            "WorktreeEmpty",
            "WorktreeList",
        ),
        method(
            "diff",
            "domain.worktree.diff",
            DomainMethodKind::Query,
            "WorktreeDiffParams",
            "WorktreeDiff",
        ),
        method(
            "snapshots",
            "domain.worktree.snapshots",
            DomainMethodKind::Query,
            "WorktreeKey",
            "WorktreeSnapshots",
        ),
        method(
            "watch",
            "domain.worktree.watch",
            DomainMethodKind::Watch,
            "WorktreeEmpty",
            "WorktreeList",
        ),
        method(
            "allocate",
            "domain.worktree.allocate",
            DomainMethodKind::Mutation,
            "WorktreeAllocate",
            "WorktreeResult",
        ),
        method(
            "retrySetup",
            "domain.worktree.retrySetup",
            DomainMethodKind::Mutation,
            "WorktreeKey",
            "WorktreeResult",
        ),
        method(
            "land",
            "domain.worktree.land",
            DomainMethodKind::Mutation,
            "WorktreeLand",
            "WorktreeResult",
        ),
        method(
            "release",
            "domain.worktree.release",
            DomainMethodKind::Mutation,
            "WorktreeRelease",
            "WorktreeResult",
        ),
    ],
};
pub(crate) fn invalid() -> DomainHandlerError {
    DomainHandlerError::Rejected {
        code: "INVALID_PARAMS",
        message: "invalid worktree request".into(),
    }
}
pub(crate) fn parse<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, DomainHandlerError> {
    serde_json::from_value(v.clone()).map_err(|_| invalid())
}
pub(crate) fn prepare(
    name: &str,
    raw: &Value,
) -> Result<(Value, Option<String>), DomainHandlerError> {
    let canonical = match name {
        "allocate" => {
            let p: WorktreeAllocate = parse(raw)?;
            if p.first_message.trim().is_empty()
                || p.first_message.len() > 256 * 1024
                || uuid::Uuid::parse_str(&p.send_id).is_err()
                || p.base_branch.is_empty()
            {
                return Err(invalid());
            }
            serde_json::to_value(p)
        }
        "retrySetup" => serde_json::to_value(parse::<WorktreeKey>(raw)?),
        "land" => {
            let p: WorktreeLand = parse(raw)?;
            if !matches!(p.strategy.as_str(), "merge_local" | "push_branch")
                || !matches!(p.expected_oid.len(), 40 | 64)
                || !p.expected_oid.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(invalid());
            }
            serde_json::to_value(p)
        }
        "release" => serde_json::to_value(parse::<WorktreeRelease>(raw)?),
        _ => return Err(invalid()),
    }
    .map_err(|_| invalid())?;
    let target = canonical["worktreeId"]
        .as_str()
        .map(|id| uuid::Uuid::parse_str(id).map(|v| format!("worktree:{v}")))
        .transpose()
        .map_err(|_| invalid())?;
    Ok((canonical, target))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn worktree_wire_surface_and_closed_mutation_parameters() {
        assert_eq!(SPEC.methods.len(), 9);
        for m in SPEC.methods {
            assert!(matches!(
                m.target_scope,
                DomainTargetScope::ProjectScope { .. }
            ));
            if matches!(m.kind, DomainMethodKind::Mutation) {
                assert_eq!(m.surfaces, &[DomainSurface::NativeDesktopLoopback]);
                assert_eq!(m.required_grant, DomainGrant::NativeOwnerOnly);
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let key = json!({"worktreeId":id});
        assert_eq!(
            prepare("retrySetup", &key).unwrap().1,
            Some(format!("worktree:{id}"))
        );
        assert!(prepare("retrySetup", &json!({"worktreeId":id,"projectId":"other"})).is_err());
        assert!(
            prepare(
                "allocate",
                &json!({"sendId":id,"firstMessage":"x","baseBranch":"main","setup":"untrusted"})
            )
            .is_err()
        );
        assert!(prepare("land", &json!({"worktreeId":id,"expectedOid":"HEAD","targetBranch":"main","strategy":"merge_local"})).is_err());
    }
}
