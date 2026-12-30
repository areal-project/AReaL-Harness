use super::{
    DomainExecutionContext, DomainHandlerError,
    schema::{
        DomainContractType, DomainGrant, DomainMethodKind, DomainMethodSpec, DomainSpec,
        DomainSurface, DomainTargetScope, TsTypeDecl,
    },
};
use crate::domain_struct;
use serde_json::{Value, json};

domain_struct! {
    pub struct PingEchoParams {
        #[wire("message")]
        pub message: String,
    }
}

domain_struct! {
    pub struct PingEchoResult {
        #[wire("message")]
        pub message: String,
        #[wire("hostGeneration")]
        pub host_generation: String,
    }
}

domain_struct! {
    pub struct PingGetParams {
        #[wire("key")]
        pub key: String,
    }
}

domain_struct! {
    pub struct PingGetResult {
        #[wire("key")]
        pub key: String,
        #[wire("value")]
        pub value: Option<String>,
        #[wire("revision")]
        pub revision: u32,
    }
}

domain_struct! {
    pub struct PingSetParams {
        #[wire("key")]
        pub key: String,
        #[wire("value")]
        pub value: String,
    }
}

domain_struct! {
    pub struct PingSetResult {
        #[wire("key")]
        pub key: String,
        #[wire("value")]
        pub value: String,
        #[wire("revision")]
        pub revision: u32,
    }
}

domain_struct! {
    pub struct PingWatchParams {
        #[wire("key")]
        pub key: String,
    }
}

domain_struct! {
    pub struct PingWatchSnapshot {
        #[wire("key")]
        pub key: String,
        #[wire("value")]
        pub value: Option<String>,
        #[wire("revision")]
        pub revision: u32,
    }
}

domain_struct! {
    pub struct PingWatchDelta {
        #[wire("key")]
        pub key: String,
        #[wire("value")]
        pub value: Option<String>,
        #[wire("revision")]
        pub revision: u32,
    }
}

const TYPES: &[TsTypeDecl] = &[
    PingEchoParams::DECL,
    PingEchoResult::DECL,
    PingGetParams::DECL,
    PingGetResult::DECL,
    PingSetParams::DECL,
    PingSetResult::DECL,
    PingWatchParams::DECL,
    PingWatchSnapshot::DECL,
    PingWatchDelta::DECL,
];

// Read-only probes exercise the same surface and grant checks as product methods.
const fn probe(
    name: &'static str,
    wire_method: &'static str,
    grant: DomainGrant,
) -> DomainMethodSpec {
    DomainMethodSpec {
        domain: "_ping",
        name,
        wire_method,
        kind: DomainMethodKind::Query,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: grant,
        surfaces: match grant {
            DomainGrant::NativeOwnerOnly => &[DomainSurface::NativeDesktopLoopback],
            _ => DomainSurface::ALL,
        },
        params_type: "PingEchoParams",
        result_type: "PingEchoResult",
        watch_delta_type: None,
        watch_replaceable: false,
    }
}

const METHODS: &[DomainMethodSpec] = &[
    DomainMethodSpec {
        domain: "_ping",
        name: "echo",
        wire_method: "domain._ping.echo",
        kind: DomainMethodKind::Query,
        target_scope: DomainTargetScope::HostScope,
        required_grant: DomainGrant::Observe,
        surfaces: DomainSurface::ALL,
        params_type: "PingEchoParams",
        result_type: "PingEchoResult",
        watch_delta_type: None,
        watch_replaceable: false,
    },
    DomainMethodSpec {
        domain: "_ping",
        name: "get",
        wire_method: "domain._ping.get",
        kind: DomainMethodKind::Query,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: DomainGrant::Observe,
        surfaces: DomainSurface::ALL,
        params_type: "PingGetParams",
        result_type: "PingGetResult",
        watch_delta_type: None,
        watch_replaceable: false,
    },
    DomainMethodSpec {
        domain: "_ping",
        name: "set",
        wire_method: "domain._ping.set",
        kind: DomainMethodKind::Mutation,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: DomainGrant::Submit,
        surfaces: DomainSurface::ALL,
        params_type: "PingSetParams",
        result_type: "PingSetResult",
        watch_delta_type: None,
        watch_replaceable: false,
    },
    DomainMethodSpec {
        domain: "_ping",
        name: "watch",
        wire_method: "domain._ping.watch",
        kind: DomainMethodKind::Watch,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: DomainGrant::Observe,
        surfaces: DomainSurface::ALL,
        params_type: "PingWatchParams",
        result_type: "PingWatchSnapshot",
        watch_delta_type: Some("PingWatchDelta"),
        watch_replaceable: true,
    },
    probe(
        "interrupt",
        "domain._ping.interrupt",
        DomainGrant::Interrupt,
    ),
    probe("answer", "domain._ping.answer", DomainGrant::Answer),
    probe(
        "pauseTask",
        "domain._ping.pauseTask",
        DomainGrant::PauseTask,
    ),
    probe("review", "domain._ping.review", DomainGrant::Review),
    probe("manage", "domain._ping.manage", DomainGrant::Manage),
    probe(
        "nativeOwnerOnly",
        "domain._ping.nativeOwnerOnly",
        DomainGrant::NativeOwnerOnly,
    ),
];

pub const SPEC: DomainSpec = DomainSpec {
    domain: "_ping",
    ts_const_prefix: "PING",
    ts_interface_name: "PingDomainContract",
    types: TYPES,
    methods: METHODS,
};

fn validate_key(key: &str) -> Result<(), DomainHandlerError> {
    if key.is_empty() || key.len() > 128 || key.chars().any(char::is_control) {
        return Err(DomainHandlerError::Rejected {
            code: "INVALID_PARAMS",
            message: "invalid key".to_owned(),
        });
    }
    Ok(())
}

pub fn watch_topic(canonical_project_id: &str, key: &str) -> String {
    format!("_ping:{canonical_project_id}:{key}")
}

/// Validates and canonicalizes parameters + extracts the safe target locator before journal lookup (`B2`).
pub fn prepare_mutation_target(
    method_name: &str,
    raw_params: &Value,
) -> Result<(Value, Value), DomainHandlerError> {
    match method_name {
        "set" => {
            let typed: PingSetParams =
                serde_json::from_value(raw_params.clone()).map_err(|_| {
                    DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "invalid parameters".to_owned(),
                    }
                })?;
            validate_key(&typed.key)?;
            if typed.value.len() > 4096 {
                return Err(DomainHandlerError::Rejected {
                    code: "INPUT_LIMIT_EXCEEDED",
                    message: "payload exceeds size limit".to_owned(),
                });
            }
            let canonical =
                serde_json::to_value(&typed).map_err(|_| DomainHandlerError::Rejected {
                    code: "INVALID_PARAMS",
                    message: "invalid parameters".to_owned(),
                })?;
            let safe_target = json!({
                "kind": "pingKey",
                "key": typed.key,
            });
            Ok((canonical, safe_target))
        }
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain mutation".to_owned(),
        }),
    }
}

pub async fn handle_query(
    ctx: &DomainExecutionContext<'_>,
    method_name: &str,
    raw_params: &Value,
) -> Result<Value, DomainHandlerError> {
    match method_name {
        "echo" | "interrupt" | "answer" | "pauseTask" | "review" | "manage" | "nativeOwnerOnly" => {
            let typed: PingEchoParams =
                serde_json::from_value(raw_params.clone()).map_err(|_| {
                    DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "invalid parameters".to_owned(),
                    }
                })?;
            if typed.message.is_empty() || typed.message.len() > 256 {
                return Err(DomainHandlerError::Rejected {
                    code: "INVALID_PARAMS",
                    message: "invalid parameters".to_owned(),
                });
            }
            let res = PingEchoResult {
                message: typed.message,
                host_generation: ctx.host_generation.to_owned(),
            };
            Ok(serde_json::to_value(res).unwrap())
        }
        "get" => {
            let typed: PingGetParams =
                serde_json::from_value(raw_params.clone()).map_err(|_| {
                    DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "invalid parameters".to_owned(),
                    }
                })?;
            validate_key(&typed.key)?;
            let project_id =
                ctx.canonical_project_id
                    .ok_or_else(|| DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "missing project scope".to_owned(),
                    })?;
            let (value, revision) = ctx
                .store
                .ping_get(project_id, &typed.key)
                .map_err(DomainHandlerError::Indeterminate)?;
            let res = PingGetResult {
                key: typed.key,
                value,
                revision,
            };
            Ok(serde_json::to_value(res).unwrap())
        }
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain query".to_owned(),
        }),
    }
}

pub async fn handle_mutation(
    ctx: &DomainExecutionContext<'_>,
    method_name: &str,
    canonical_params: &Value,
) -> Result<Value, DomainHandlerError> {
    match method_name {
        "set" => {
            let typed: PingSetParams =
                serde_json::from_value(canonical_params.clone()).map_err(|_| {
                    DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "invalid parameters".to_owned(),
                    }
                })?;
            validate_key(&typed.key)?;
            let project_id =
                ctx.canonical_project_id
                    .ok_or_else(|| DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "missing project scope".to_owned(),
                    })?;
            let revision = ctx
                .store
                .ping_set(project_id, &typed.key, &typed.value)
                .map_err(DomainHandlerError::Indeterminate)?;
            let delta = PingWatchDelta {
                key: typed.key.clone(),
                value: Some(typed.value.clone()),
                revision,
            };
            ctx.watches.publish(
                &watch_topic(project_id, &typed.key),
                revision,
                &serde_json::to_value(&delta).unwrap(),
            );
            let res = PingSetResult {
                key: typed.key,
                value: typed.value,
                revision,
            };
            Ok(serde_json::to_value(res).unwrap())
        }
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain mutation".to_owned(),
        }),
    }
}

pub async fn handle_watch_baseline(
    ctx: &DomainExecutionContext<'_>,
    method_name: &str,
    raw_params: &Value,
) -> Result<(String, u32, Value), DomainHandlerError> {
    match method_name {
        "watch" => {
            let typed: PingWatchParams =
                serde_json::from_value(raw_params.clone()).map_err(|_| {
                    DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "invalid parameters".to_owned(),
                    }
                })?;
            validate_key(&typed.key)?;
            let project_id =
                ctx.canonical_project_id
                    .ok_or_else(|| DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        message: "missing project scope".to_owned(),
                    })?;
            let (value, revision) = ctx
                .store
                .ping_get(project_id, &typed.key)
                .map_err(DomainHandlerError::Indeterminate)?;
            let snap = PingWatchSnapshot {
                key: typed.key.clone(),
                value,
                revision,
            };
            Ok((
                watch_topic(project_id, &typed.key),
                revision,
                serde_json::to_value(snap).unwrap(),
            ))
        }
        _ => Err(DomainHandlerError::Rejected {
            code: "methodNotFound",
            message: "unknown domain watch".to_owned(),
        }),
    }
}
