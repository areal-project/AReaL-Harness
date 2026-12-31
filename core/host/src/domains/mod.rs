//! Thin-Gateway Host `DomainRouter` (`domainsV1`), closed-envelope pre-queue resolution (`G2`),
//! fine-grained `Session` authorization (`B1`), `Host.journal` mutation orchestration (`B2`),
//! and bounded domain watch fan-out (`D2`).

pub mod bookmarks;
pub mod codegen;
pub mod nsh_browser;
pub mod ping;
pub(crate) mod schedules;
pub mod schema;
pub mod watch;
pub mod worktree;

use crate::domain_store::DomainStore;
use anyhow::Result;
use schema::{
    DomainLane, DomainMethodKind, DomainMethodSpec, DomainSpec, DomainSurface, DomainTargetScope,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::OnceCell;
use std::path::Path;
use watch::{DomainWatchHub, WatchScopeBinding};

pub const CAPABILITY_DOMAINS_V1: &str = "domainsV1";
pub const METHOD_DOMAIN_RECEIPT: &str = "domain.receipt";
pub const METHOD_DOMAIN_UNSUBSCRIBE: &str = "domain.unsubscribe";

/// Authoritative registry of all compiled Host V2 domains (`G2`).
pub const REGISTERED_DOMAINS: &[DomainSpec] = &[
    ping::SPEC,
    nsh_browser::SPEC,
    bookmarks::SPEC,
    schedules::SPEC,
    worktree::SPEC,
];

pub fn is_domain_wire_method(method: &str) -> bool {
    method == METHOD_DOMAIN_RECEIPT
        || method == METHOD_DOMAIN_UNSUBSCRIBE
        || method.starts_with("domain.")
}

pub fn lookup_method_spec(wire_method: &str) -> Option<&'static DomainMethodSpec> {
    for domain in REGISTERED_DOMAINS {
        for spec in domain.methods {
            if spec.wire_method == wire_method {
                return Some(spec);
            }
        }
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainWireContext {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_revision: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DomainReceiptParams {
    command_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DomainUnsubscribeParams {
    subscription_id: String,
}

#[derive(Clone, Debug)]
pub enum DomainCallTarget {
    Method(&'static DomainMethodSpec),
    Receipt { command_id: String },
    Unsubscribe { subscription_id: String },
}

impl DomainCallTarget {
    pub fn wire_method_name(&self) -> &'static str {
        match self {
            Self::Method(spec) => spec.wire_method,
            Self::Receipt { .. } => METHOD_DOMAIN_RECEIPT,
            Self::Unsubscribe { .. } => METHOD_DOMAIN_UNSUBSCRIBE,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ResolvedDomainEnvelope {
    pub id: String,
    pub target: DomainCallTarget,
    pub lane: DomainLane,
    pub params: Value,
    pub context: Option<DomainWireContext>,
    pub command_id: Option<String>,
}

#[derive(Debug)]
pub enum PreQueueError {
    /// Request lacks a valid correlatable `id` (`1..=64` chars) -> drop connection on Loopback WS.
    FatalInvalidId,
    /// Structured JSON-RPC rejection with valid `id`.
    Rpc {
        id: String,
        code: &'static str,
        message: &'static str,
        reason: Option<&'static str>,
        command_id: Option<String>,
        submission_unknown: Option<bool>,
    },
}

/// Resolves and validates any `domain.*` envelope **before** lane queuing (`G2`), guaranteeing
/// `domain.receipt` and `domain.unsubscribe` always enter `DomainLane::Control` even under command saturation.
pub fn resolve_pre_queue(
    raw: &Value,
    negotiated: bool,
    require_version: bool,
) -> std::result::Result<Option<ResolvedDomainEnvelope>, PreQueueError> {
    let Some(method) = raw.get("method").and_then(Value::as_str) else {
        return Ok(None);
    };
    if !is_domain_wire_method(method) {
        return Ok(None);
    }

    let Some(id) = raw
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| (1..=64).contains(&id.len()))
    else {
        return Err(PreQueueError::FatalInvalidId);
    };
    let id = id.to_owned();
    let raw_cmd_id = raw
        .get("commandId")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let reject = |code: &'static str,
                  message: &'static str,
                  reason: Option<&'static str>,
                  submission_unknown: Option<bool>| {
        PreQueueError::Rpc {
            id: id.clone(),
            code,
            message,
            reason,
            command_id: raw_cmd_id.clone(),
            submission_unknown,
        }
    };

    if require_version {
        if raw.get("version").and_then(Value::as_u64) != Some(u64::from(crate::VERSION)) {
            return Err(reject(
                "unsupportedVersion",
                "Host requires version 1",
                None,
                Some(false),
            ));
        }
    } else if let Some(ver) = raw.get("version")
        && ver.as_u64() != Some(u64::from(crate::VERSION))
    {
        return Err(reject(
            "unsupportedVersion",
            "Host requires version 1",
            None,
            Some(false),
        ));
    }

    let Some(obj) = raw.as_object() else {
        return Err(reject(
            "INVALID_PARAMS",
            "invalid request",
            None,
            Some(false),
        ));
    };
    if !obj.keys().all(|k| {
        matches!(
            k.as_str(),
            "version" | "id" | "method" | "params" | "context" | "commandId"
        )
    }) {
        return Err(reject(
            "INVALID_PARAMS",
            "invalid request",
            Some("unknownEnvelopeField"),
            Some(false),
        ));
    }

    if !negotiated {
        return Err(reject(
            "CAPABILITY_UNAVAILABLE",
            "domainsV1 capability was not negotiated",
            Some("domainsV1Required"),
            Some(false),
        ));
    }

    let Some(params) = raw.get("params").filter(|p| p.is_object()) else {
        return Err(reject(
            "INVALID_PARAMS",
            "invalid parameters",
            None,
            Some(false),
        ));
    };

    let parsed_context = match raw.get("context") {
        None => None,
        Some(ctx_val) => {
            let ctx: DomainWireContext = serde_json::from_value(ctx_val.clone())
                .map_err(|_| reject("INVALID_PARAMS", "invalid parameters", None, Some(false)))?;
            if ctx.project_id.trim().is_empty() || ctx.project_id.len() > 128 {
                return Err(reject(
                    "INVALID_PARAMS",
                    "invalid parameters",
                    None,
                    Some(false),
                ));
            }
            if ctx
                .service_generation
                .as_ref()
                .is_some_and(|g| g.trim().is_empty() || g.len() > 128)
            {
                return Err(reject(
                    "INVALID_PARAMS",
                    "invalid parameters",
                    None,
                    Some(false),
                ));
            }
            Some(ctx)
        }
    };

    if method == METHOD_DOMAIN_RECEIPT {
        if raw.get("commandId").is_some() {
            return Err(reject(
                "INVALID_PARAMS",
                "invalid parameters",
                None,
                Some(false),
            ));
        }
        let parsed: DomainReceiptParams = serde_json::from_value(params.clone())
            .map_err(|_| reject("INVALID_PARAMS", "invalid parameters", None, Some(false)))?;
        let normalized_uuid = uuid::Uuid::parse_str(&parsed.command_id)
            .map_err(|_| reject("INVALID_PARAMS", "invalid parameters", None, Some(false)))?
            .to_string();
        return Ok(Some(ResolvedDomainEnvelope {
            id,
            target: DomainCallTarget::Receipt {
                command_id: normalized_uuid,
            },
            lane: DomainLane::Control,
            params: params.clone(),
            context: parsed_context,
            command_id: None,
        }));
    }

    if method == METHOD_DOMAIN_UNSUBSCRIBE {
        if raw.get("commandId").is_some() || parsed_context.is_some() {
            return Err(reject(
                "INVALID_PARAMS",
                "invalid parameters",
                None,
                Some(false),
            ));
        }
        let parsed: DomainUnsubscribeParams = serde_json::from_value(params.clone())
            .map_err(|_| reject("INVALID_PARAMS", "invalid parameters", None, Some(false)))?;
        if parsed.subscription_id.is_empty() || parsed.subscription_id.len() > 128 {
            return Err(reject(
                "INVALID_PARAMS",
                "invalid parameters",
                None,
                Some(false),
            ));
        }
        return Ok(Some(ResolvedDomainEnvelope {
            id,
            target: DomainCallTarget::Unsubscribe {
                subscription_id: parsed.subscription_id,
            },
            lane: DomainLane::Control,
            params: params.clone(),
            context: None,
            command_id: None,
        }));
    }

    let Some(spec) = lookup_method_spec(method) else {
        return Err(reject(
            "methodNotFound",
            "unknown domain method",
            None,
            Some(false),
        ));
    };

    match spec.target_scope {
        DomainTargetScope::HostScope => {
            if parsed_context.is_some() {
                return Err(reject(
                    "INVALID_PARAMS",
                    "invalid parameters",
                    Some("unexpectedContext"),
                    Some(false),
                ));
            }
        }
        DomainTargetScope::ProjectScope {
            require_live_service,
        } => {
            let Some(ctx) = &parsed_context else {
                return Err(reject(
                    "INVALID_PARAMS",
                    "missing parameters",
                    Some("contextRequired"),
                    Some(false),
                ));
            };
            if require_live_service && ctx.service_generation.is_none() {
                return Err(reject(
                    "INVALID_PARAMS",
                    "missing generation",
                    Some("serviceGenerationRequired"),
                    Some(false),
                ));
            }
        }
    }

    let validated_command_id = match spec.kind {
        DomainMethodKind::Mutation => {
            let Some(cmd_val) = raw.get("commandId").and_then(Value::as_str) else {
                return Err(reject(
                    "INVALID_PARAMS",
                    "missing request",
                    Some("commandIdRequired"),
                    Some(false),
                ));
            };
            let normalized = uuid::Uuid::parse_str(cmd_val)
                .map_err(|_| reject("INVALID_PARAMS", "invalid request", None, Some(false)))?
                .to_string();
            Some(normalized)
        }
        DomainMethodKind::Query | DomainMethodKind::Watch => {
            if raw.get("commandId").is_some() {
                return Err(reject(
                    "INVALID_PARAMS",
                    "invalid request",
                    Some("unexpectedCommandId"),
                    Some(false),
                ));
            }
            None
        }
    };

    Ok(Some(ResolvedDomainEnvelope {
        id,
        target: DomainCallTarget::Method(spec),
        lane: spec.lane(),
        params: params.clone(),
        context: parsed_context,
        command_id: validated_command_id,
    }))
}

#[derive(Debug)]
pub enum DomainHandlerError {
    /// Deterministic validation / business refusal with proof that 0 domain mutations occurred.
    Rejected { code: &'static str, message: String },
    /// Indeterminate storage / Core failure after admission -> preserves `UNKNOWN` (`submissionUnknown: true`).
    Indeterminate(anyhow::Error),
}

type OwnerCheck<'a> = (&'a str, &'a dyn Fn() -> Result<()>);
pub struct DomainExecutionContext<'a> {
    pub(crate) schedules: &'a dyn schedules::SchedulePort,
    pub(crate) command_id: Option<&'a str>,
    pub(crate) canonical_scope: &'a str,
    pub(crate) host: &'a std::rc::Rc<crate::server::Host>,
    pub(crate) mutation: Option<OwnerCheck<'a>>,
    pub store: &'a DomainStore,
    pub watches: &'a DomainWatchHub,
    pub host_id: &'a str,
    pub host_generation: &'a str,
    pub principal_id: &'a str,
    pub surface: DomainSurface,
    pub canonical_project_id: Option<&'a str>,
    pub caller_project_id: Option<&'a str>,
    pub service_generation: Option<&'a str>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DomainAuthFence {
    Host {
        host_generation: String,
    },
    Project {
        canonical_project_id: String,
        caller_project_id: String,
        host_generation: String,
        observed_service_generation: Option<String>,
        explicit_service_generation: Option<String>,
        require_live_service: bool,
    },
}

impl DomainAuthFence {
    pub fn canonical_scope_key(&self) -> String {
        match self {
            Self::Host { .. } => "host".to_owned(),
            Self::Project {
                canonical_project_id,
                ..
            } => format!("project:{canonical_project_id}"),
        }
    }

    pub fn canonical_project_id(&self) -> Option<&str> {
        match self {
            Self::Host { .. } => None,
            Self::Project {
                canonical_project_id,
                ..
            } => Some(canonical_project_id),
        }
    }

    pub fn caller_project_id(&self) -> Option<&str> {
        match self {
            Self::Host { .. } => None,
            Self::Project {
                caller_project_id, ..
            } => Some(caller_project_id),
        }
    }

    pub fn service_generation(&self) -> Option<&str> {
        match self {
            Self::Host { .. } => None,
            Self::Project {
                observed_service_generation,
                ..
            } => observed_service_generation.as_deref(),
        }
    }

    pub fn to_watch_scope(&self) -> WatchScopeBinding {
        match self {
            Self::Host { host_generation } => WatchScopeBinding::Host {
                host_generation: host_generation.clone(),
            },
            Self::Project {
                canonical_project_id,
                caller_project_id,
                host_generation,
                observed_service_generation,
                explicit_service_generation,
                ..
            } => WatchScopeBinding::Project {
                canonical_project_id: canonical_project_id.clone(),
                caller_project_id: caller_project_id.clone(),
                host_generation: host_generation.clone(),
                observed_service_generation: observed_service_generation.clone(),
                explicit_service_generation: explicit_service_generation.clone(),
            },
        }
    }
}

/// Shared Host-level domain runtime holding the additive SQLite `DomainStore` and `DomainWatchHub`.
#[derive(Default)]
pub(crate) struct DomainRuntime {
    store: OnceCell<DomainStore>,
    pub(crate) watches: DomainWatchHub,
    #[cfg(test)]
    pub(crate) after_await_hook: std::cell::RefCell<Option<Box<dyn FnOnce()>>>,
}

impl DomainRuntime {
    pub(crate) fn store(&self, home: &Path) -> Result<&DomainStore> {
        if let Some(s) = self.store.get() {
            return Ok(s);
        }
        let opened = DomainStore::open(home)?;
        Ok(self.store.get_or_init(|| opened))
    }

    pub(crate) async fn yield_point(&self) {
        tokio::task::yield_now().await;
        #[cfg(test)]
        if let Some(hook) = self.after_await_hook.borrow_mut().take() {
            hook();
        }
    }
}

/// Formatted outcome of a domain RPC ready to wrap into Loopback WS (`{"version":1,"id",...}`)
/// or Remote Gateway (`{"id",...}`) response frames.
pub(crate) struct ExecutedDomainReply {
    pub id: String,
    pub payload: std::result::Result<Value, Value>,
    /// Set for `Watch` calls so the transport flushes the baseline RPC response FIRST and then
    /// calls `watch_feed.activate_after_baseline(&sub_id)` (`D2`).
    pub activate_watch_after_send: Option<String>,
}

pub(crate) fn format_domain_error(
    code: &str,
    message: &str,
    reason: Option<&str>,
    command_id: Option<&str>,
    submission_unknown: Option<bool>,
) -> Value {
    let diag_id = crate::wire::diagnostic_id();
    let mut obj = json!({
        "code": code,
        "message": message,
        "diagnosticId": diag_id,
    });
    if let Some(r) = reason {
        obj["reason"] = json!(r);
    }
    if let Some(cid) = command_id {
        obj["commandId"] = json!(cid);
    }
    if let Some(unknown) = submission_unknown {
        obj["submissionUnknown"] = json!(unknown);
    }
    obj
}

pub(crate) fn format_pre_queue_error(err: PreQueueError, with_version: bool) -> Option<Value> {
    match err {
        PreQueueError::FatalInvalidId => None,
        PreQueueError::Rpc {
            id,
            code,
            message,
            reason,
            command_id,
            submission_unknown,
        } => {
            let error_obj = format_domain_error(
                code,
                message,
                reason,
                command_id.as_deref(),
                submission_unknown,
            );
            Some(if with_version {
                json!({ "version": crate::VERSION, "id": id, "error": error_obj })
            } else {
                json!({ "id": id, "error": error_obj })
            })
        }
    }
}

pub(crate) fn dispatch_prepare_mutation(
    spec: &DomainMethodSpec,
    raw_params: &Value,
) -> Result<(Value, Option<String>), DomainHandlerError> {
    match spec.domain {
        "schedules" => schedules::prepare(spec.name, raw_params),
        "worktree" => worktree::prepare(spec.name, raw_params),
        "bookmarks" => bookmarks::prepare_mutation_target(spec.name, raw_params),
        "_ping" => ping::prepare_mutation_target(spec.name, raw_params),
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain".to_owned(),
        }),
    }
}

pub(crate) async fn dispatch_query(
    spec: &DomainMethodSpec,
    ctx: &DomainExecutionContext<'_>,
    raw_params: &Value,
) -> Result<Value, DomainHandlerError> {
    match spec.domain {
        "schedules" => schedules::query(ctx, spec.name, raw_params),
        "worktree" => {
            crate::server::worktree_catalog::domain::query(ctx, spec.name, raw_params).await
        }
        "bookmarks" => bookmarks::list(ctx, raw_params),
        "nsh_browser" => nsh_browser::handle(ctx, spec.name, raw_params).await,
        "_ping" => ping::handle_query(ctx, spec.name, raw_params).await,
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain".to_owned(),
        }),
    }
}

pub(crate) async fn dispatch_mutation(
    spec: &DomainMethodSpec,
    ctx: &DomainExecutionContext<'_>,
    canonical_params: &Value,
) -> Result<Value, DomainHandlerError> {
    match spec.domain {
        "schedules" => schedules::mutate(ctx, spec.name, canonical_params),
        "worktree" => {
            Box::pin(crate::server::worktree_catalog::domain::mutate(
                ctx,
                spec.name,
                canonical_params,
            ))
            .await
        }
        "bookmarks" => bookmarks::mutate(ctx, spec.name, canonical_params),
        "_ping" => ping::handle_mutation(ctx, spec.name, canonical_params).await,
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain".to_owned(),
        }),
    }
}

pub(crate) enum PreparedWatch {
    Schedules,
    Bookmarks,
    Worktree,
    Ping { project_id: String, key: String },
}

pub(crate) fn prepare_watch(
    spec: &DomainMethodSpec,
    project_id: Option<&str>,
    raw_params: &Value,
) -> Result<(String, PreparedWatch), DomainHandlerError> {
    match (spec.domain, spec.name) {
        ("schedules", _) => schedules::watch(project_id, raw_params),
        ("worktree", "watch") => {
            worktree::parse::<worktree::WorktreeEmpty>(raw_params)?;
            Ok((
                crate::server::worktree_catalog::domain::topic(
                    project_id.ok_or_else(worktree::invalid)?,
                ),
                PreparedWatch::Worktree,
            ))
        }
        ("bookmarks", "watch") => bookmarks::prepare_watch(project_id, raw_params),
        ("_ping", "watch") => ping::prepare_watch(project_id, raw_params),
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain watch".to_owned(),
        }),
    }
}

pub(crate) async fn dispatch_watch_baseline(
    watch: PreparedWatch,
    ctx: &DomainExecutionContext<'_>,
) -> Result<(u32, Value), DomainHandlerError> {
    match watch {
        PreparedWatch::Schedules => schedules::baseline(ctx),
        PreparedWatch::Worktree => crate::server::worktree_catalog::domain::baseline(ctx),
        PreparedWatch::Bookmarks => bookmarks::snapshot(ctx),
        PreparedWatch::Ping { project_id, key } => {
            ping::handle_watch_baseline(ctx, &project_id, key).await
        }
    }
}

#[cfg(test)]
mod tests;
