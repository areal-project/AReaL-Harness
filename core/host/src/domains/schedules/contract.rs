use super::super::schema::*;

crate::domain_struct! { pub struct ScheduleEmpty {
}}

crate::domain_struct! { pub struct ScheduleId {
    #[wire("taskId")] pub task_id: String,
}}

crate::domain_struct! { pub struct ScheduleThread {
    #[wire("threadId")] pub thread_id: String,
}}

crate::domain_struct! { pub struct ScheduleWindow {
    #[wire("timeZone")] pub time_zone: String,
    #[wire("startLocalTime")] pub start_local_time: String,
    #[wire("endLocalTime")] pub end_local_time: String,
    #[wire("weekdays")] pub weekdays: Vec<u8>,
}}

crate::domain_struct! { pub struct ScheduleMisfire {
    #[wire("kind")] pub kind: String,
    #[wire("maxLatenessSeconds")] pub max_lateness_seconds: Option<u32>,
}}

crate::domain_struct! { pub struct ScheduleRule {
    #[wire("kind")] pub kind: String,
    #[wire("at")] pub at: Option<u32>,
    #[wire("anchorAt")] pub anchor_at: Option<u32>,
    #[wire("intervalSeconds")] pub interval_seconds: Option<u32>,
    #[wire("expr")] pub expr: Option<String>,
    #[wire("timeZone")] pub time_zone: Option<String>,
    #[wire("activeWindow")] pub active_window: Option<ScheduleWindow>,
    #[wire("frequency")] pub frequency: Option<String>,
    #[wire("interval")] pub interval: Option<u16>,
    #[wire("localTime")] pub local_time: Option<String>,
    #[wire("anchorDate")] pub anchor_date: Option<String>,
    #[wire("weekdays")] pub weekdays: Vec<u8>,
    #[wire("monthDays")] pub month_days: Vec<String>,
}}

crate::domain_struct! { pub struct SchedulePlan {
    #[wire("version")] pub version: u8,
    #[wire("rule")] pub rule: ScheduleRule,
    #[wire("misfire")] pub misfire: ScheduleMisfire,
    #[wire("overlap")] pub overlap: String,
}}

crate::domain_struct! { pub struct ScheduleCreate {
    #[wire("title")] pub title: String,
    #[wire("objective")] pub objective: String,
    #[wire("schedule")] pub schedule: SchedulePlan,
    #[wire("threadId")] pub thread_id: Option<String>,
    #[wire("workspacePreference")] pub workspace_preference: Option<String>,
    #[wire("workspaceBaseRef")] pub workspace_base_ref: Option<String>,
}}

crate::domain_struct! { pub struct ScheduleUpdate {
    #[wire("taskId")] pub task_id: String,
    #[wire("expectedRevision")] pub expected_revision: u32,
    #[wire("title")] pub title: String,
    #[wire("objective")] pub objective: String,
    #[wire("schedule")] pub schedule: Option<SchedulePlan>,
    #[wire("workspacePreference")] pub workspace_preference: Option<String>,
    #[wire("workspaceBaseRef")] pub workspace_base_ref: Option<String>,
}}

crate::domain_struct! { pub struct ScheduleControl {
    #[wire("taskId")] pub task_id: String,
    #[wire("expectedRevision")] pub expected_revision: u32,
    #[wire("action")] pub action: String,
    #[wire("expectedRunId")] pub expected_run_id: Option<String>,
    #[wire("safeUndo")] pub safe_undo: Option<bool>,
}}

crate::domain_struct! { pub struct ScheduleMarkRead {
    #[wire("taskId")] pub task_id: String,
    #[wire("upToProgressSeq")] pub up_to_progress_seq: u32,
}}

crate::domain_struct! { pub struct ScheduleRun {
    #[wire("runId")] pub run_id: String,
    #[wire("status")] pub status: String,
    #[wire("scheduledAt")] pub scheduled_at: u32,
    #[wire("trigger")] pub trigger: String,
    #[wire("threadId")] pub thread_id: Option<String>,
    #[wire("completedAt")] pub completed_at: Option<u32>,
    #[wire("cancelRequested")] pub cancel_requested: bool,
}}

crate::domain_struct! { pub struct ScheduleTask {
    #[wire("taskId")] pub task_id: String,
    #[wire("projectId")] pub project_id: Option<String>,
    #[wire("scopeKind")] pub scope_kind: String,
    #[wire("revision")] pub revision: u32,
    #[wire("createdRevision")] pub created_revision: u32,
    #[wire("claimedRunCount")] pub claimed_run_count: u32,
    #[wire("title")] pub title: String,
    #[wire("objective")] pub objective: String,
    #[wire("schedule")] pub schedule: SchedulePlan,
    #[wire("paused")] pub paused: bool,
    #[wire("healthState")] pub health_state: String,
    #[wire("healthReason")] pub health_reason: Option<String>,
    #[wire("sourceThreadId")] pub source_thread_id: Option<String>,
    #[wire("threadId")] pub thread_id: Option<String>,
    #[wire("nextRunAt")] pub next_run_at: Option<u32>,
    #[wire("importBlocked")] pub import_blocked: bool,
    #[wire("tokenBudget")] pub token_budget: u32,
    #[wire("maxTurns")] pub max_turns: u32,
    #[wire("maxActiveSeconds")] pub max_active_seconds: u32,
    #[wire("remainingBudget")] pub remaining_budget: i32,
    #[wire("tokensUsed")] pub tokens_used: u32,
    #[wire("reservedTokens")] pub reserved_tokens: u32,
    #[wire("deleteRequested")] pub delete_requested: bool,
    #[wire("executionPolicy")] pub execution_policy: String,
    #[wire("workspacePreference")] pub workspace_preference: String,
    #[wire("workspaceBaseRef")] pub workspace_base_ref: Option<String>,
    #[wire("completionState")] pub completion_state: String,
    #[wire("latestFinding")] pub latest_finding: Option<String>,
    #[wire("completionSummary")] pub completion_summary: Option<String>,
    #[wire("progressSeq")] pub progress_seq: u32,
    #[wire("readProgressSeq")] pub read_progress_seq: u32,
    #[wire("lastProgressAtMs")] pub last_progress_at_ms: Option<String>,
    #[wire("updatedAtMs")] pub updated_at_ms: String,
    #[wire("runs")] pub runs: Vec<ScheduleRun>,
}}

crate::domain_struct! { pub struct SchedulePostback {
    #[wire("postbackId")] pub postback_id: String,
    #[wire("taskId")] pub task_id: String,
    #[wire("runId")] pub run_id: String,
    #[wire("progressSeq")] pub progress_seq: u32,
    #[wire("taskTitleSnapshot")] pub task_title_snapshot: String,
    #[wire("outcomeKind")] pub outcome_kind: String,
    #[wire("summaryText")] pub summary_text: String,
    #[wire("runThreadId")] pub run_thread_id: Option<String>,
    #[wire("createdAtMs")] pub created_at_ms: String,
}}

crate::domain_struct! { pub struct SchedulePostbacks {
    #[wire("postbacks")] pub postbacks: Vec<SchedulePostback>,
}}

crate::domain_struct! { pub struct ScheduleList {
    #[wire("tasks")] pub tasks: Vec<ScheduleTask>,
}}

crate::domain_struct! { pub struct ScheduleDetail {
    #[wire("task")] pub task: ScheduleTask,
}}

crate::domain_struct! { pub struct ScheduleRuns {
    #[wire("runs")] pub runs: Vec<ScheduleRun>,
}}

crate::domain_struct! { pub struct ScheduleVersion {
    #[wire("revision")] pub revision: u32,
}}

crate::domain_struct! { pub struct ScheduleReceipt {
    #[wire("taskId")] pub task_id: String,
    #[wire("status")] pub status: String,
    #[wire("revision")] pub revision: Option<u32>,
    #[wire("runId")] pub run_id: Option<String>,
    #[wire("error")] pub error: Option<String>,
    #[wire("readProgressSeq")] pub read_progress_seq: Option<u32>,
}}

macro_rules! method {
    ($name:literal, $host:literal, $kind:ident, $grant:ident, $params:ident, $result:ident) => {{
        const WATCH: bool = matches!(DomainMethodKind::$kind, DomainMethodKind::Watch);

        const OWNER: bool = matches!(DomainGrant::$grant, DomainGrant::NativeOwnerOnly);
        DomainMethodSpec {
            domain: "schedules",
            name: $name,
            wire_method: concat!("domain.schedules.", $name),
            kind: DomainMethodKind::$kind,
            target_scope: if $host {
                DomainTargetScope::HostScope
            } else {
                DomainTargetScope::ProjectScope {
                    require_live_service: false,
                }
            },
            required_grant: DomainGrant::$grant,
            surfaces: if OWNER {
                &[DomainSurface::NativeDesktopLoopback]
            } else {
                DomainSurface::ALL
            },
            params_type: stringify!($params),
            result_type: stringify!($result),
            watch_delta_type: if WATCH {
                Some(stringify!($result))
            } else {
                None
            },
            watch_replaceable: WATCH,
        }
    }};
}

pub const SPEC: DomainSpec = DomainSpec {
    domain: "schedules",
    ts_const_prefix: "SCHEDULES",
    ts_interface_name: "SchedulesDomainContract",
    types: &[
        ScheduleEmpty::DECL,
        ScheduleId::DECL,
        ScheduleThread::DECL,
        ScheduleWindow::DECL,
        ScheduleMisfire::DECL,
        ScheduleRule::DECL,
        SchedulePlan::DECL,
        ScheduleCreate::DECL,
        ScheduleUpdate::DECL,
        ScheduleControl::DECL,
        ScheduleMarkRead::DECL,
        ScheduleRun::DECL,
        ScheduleTask::DECL,
        SchedulePostback::DECL,
        SchedulePostbacks::DECL,
        ScheduleList::DECL,
        ScheduleDetail::DECL,
        ScheduleRuns::DECL,
        ScheduleVersion::DECL,
        ScheduleReceipt::DECL,
    ],
    methods: &[
        method!("list", false, Query, Observe, ScheduleEmpty, ScheduleList),
        method!("get", false, Query, Observe, ScheduleId, ScheduleDetail),
        method!("runs", false, Query, Observe, ScheduleId, ScheduleRuns),
        method!(
            "threadPostbacks",
            false,
            Query,
            Observe,
            ScheduleThread,
            SchedulePostbacks
        ),
        method!(
            "create",
            false,
            Mutation,
            NativeOwnerOnly,
            ScheduleCreate,
            ScheduleReceipt
        ),
        method!(
            "update",
            false,
            Mutation,
            NativeOwnerOnly,
            ScheduleUpdate,
            ScheduleReceipt
        ),
        method!(
            "control",
            false,
            Mutation,
            NativeOwnerOnly,
            ScheduleControl,
            ScheduleReceipt
        ),
        method!(
            "markRead",
            false,
            Mutation,
            Submit,
            ScheduleMarkRead,
            ScheduleReceipt
        ),
        method!(
            "watch",
            false,
            Watch,
            Observe,
            ScheduleEmpty,
            ScheduleVersion
        ),
        method!(
            "globalList",
            true,
            Query,
            NativeOwnerOnly,
            ScheduleEmpty,
            ScheduleList
        ),
        method!(
            "globalGet",
            true,
            Query,
            NativeOwnerOnly,
            ScheduleId,
            ScheduleDetail
        ),
        method!(
            "globalRuns",
            true,
            Query,
            NativeOwnerOnly,
            ScheduleId,
            ScheduleRuns
        ),
        method!(
            "globalCreate",
            true,
            Mutation,
            NativeOwnerOnly,
            ScheduleCreate,
            ScheduleReceipt
        ),
        method!(
            "globalUpdate",
            true,
            Mutation,
            NativeOwnerOnly,
            ScheduleUpdate,
            ScheduleReceipt
        ),
        method!(
            "globalControl",
            true,
            Mutation,
            NativeOwnerOnly,
            ScheduleControl,
            ScheduleReceipt
        ),
        method!(
            "globalMarkRead",
            true,
            Mutation,
            NativeOwnerOnly,
            ScheduleMarkRead,
            ScheduleReceipt
        ),
        method!(
            "hostWatch",
            true,
            Watch,
            NativeOwnerOnly,
            ScheduleEmpty,
            ScheduleVersion
        ),
        method!(
            "hostOverview",
            true,
            Query,
            NativeOwnerOnly,
            ScheduleEmpty,
            ScheduleList
        ),
    ],
};
