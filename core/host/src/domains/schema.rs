use serde::{Deserialize, Serialize};

/// Explicit transport/client surface where a domain operation is exposed (`B1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DomainSurface {
    NativeDesktopLoopback,
    WebLoopback,
    RemoteDirect,
    RemoteRelay,
}

impl DomainSurface {
    pub const ALL: &'static [Self] = &[
        Self::NativeDesktopLoopback,
        Self::WebLoopback,
        Self::RemoteDirect,
        Self::RemoteRelay,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NativeDesktopLoopback => "nativeDesktopLoopback",
            Self::WebLoopback => "webLoopback",
            Self::RemoteDirect => "remoteDirect",
            Self::RemoteRelay => "remoteRelay",
        }
    }
}

/// Exact `Session`-backed capability grant required for a domain operation (`B1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DomainGrant {
    Observe,
    Submit,
    Interrupt,
    Answer,
    PauseTask,
    Review,
    Manage,
    NativeOwnerOnly,
}

impl DomainGrant {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Observe => "observe",
            Self::Submit => "submit",
            Self::Interrupt => "interrupt",
            Self::Answer => "answer",
            Self::PauseTask => "pauseTask",
            Self::Review => "review",
            Self::Manage => "manage",
            Self::NativeOwnerOnly => "nativeOwnerOnly",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "observe" => Some(Self::Observe),
            "submit" => Some(Self::Submit),
            "interrupt" => Some(Self::Interrupt),
            "answer" => Some(Self::Answer),
            "pauseTask" => Some(Self::PauseTask),
            "review" => Some(Self::Review),
            "manage" => Some(Self::Manage),
            "nativeOwnerOnly" => Some(Self::NativeOwnerOnly),
            _ => None,
        }
    }
}

/// Scope binding for a domain operation (`B1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomainTargetScope {
    /// Host-wide scope; `context` must be omitted on the wire.
    HostScope,
    /// Project-bound scope with server-side alias resolution and live `serviceGeneration` fencing.
    ProjectScope {
        /// When `true`, `context.serviceGeneration` is mandatory and must match an active ready Core.
        /// When `false`, `context.serviceGeneration` is verified if provided, and any observed live
        /// `serviceGeneration` is still fenced across `await` points.
        require_live_service: bool,
    },
}

impl DomainTargetScope {
    pub const fn kind_str(self) -> &'static str {
        match self {
            Self::HostScope => "host",
            Self::ProjectScope { .. } => "project",
        }
    }
}

/// Operation execution semantics (`G2`, `B2`, `D2`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomainMethodKind {
    Query,
    Mutation,
    Watch,
}

impl DomainMethodKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Query => "query",
            Self::Mutation => "mutation",
            Self::Watch => "watch",
        }
    }
}

/// Execution lane resolved prior to queue admission in `loopback.rs` (`G2`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomainLane {
    Control,
    Query,
    Mutation,
}

/// Closed TypeScript / Rust schema AST for deterministic per-domain contract generation (`G2`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TsType {
    Boolean,
    /// Safe <= 53-bit integer or IEEE-754 float (`i8`, `i16`, `i32`, `u8`, `u16`, `u32`, `f32`, `f64`).
    SafeNumber {
        rust_type: &'static str,
    },
    String,
    StringLiteral(&'static str),
    Nullable(&'static TsType),
    Optional(&'static TsType),
    Array(&'static TsType),
    Named(&'static str),
    /// Explicitly modeled so codegen validation deterministically rejects open JSON values/maps
    /// or bare >53-bit integer types if anyone constructs or passes them in tests or specs.
    Forbidden {
        rust_type: &'static str,
        reason: &'static str,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TsField {
    pub name: &'static str,
    pub rust_type_token: &'static str,
    pub ty: &'static TsType,
    pub optional: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TsStructDecl {
    pub name: &'static str,
    pub fields: &'static [TsField],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TsEnumVariant {
    pub tag_value: &'static str,
    pub fields: &'static [TsField],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TsTaggedUnionDecl {
    pub name: &'static str,
    pub tag_field: &'static str,
    pub variants: &'static [TsEnumVariant],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TsTypeDecl {
    Struct(TsStructDecl),
    TaggedUnion(TsTaggedUnionDecl),
}

impl TsTypeDecl {
    pub const fn name(&self) -> &'static str {
        match self {
            Self::Struct(s) => s.name,
            Self::TaggedUnion(u) => u.name,
        }
    }
}

/// Type reflection trait implemented by `domain_struct!` so `DomainMethodSpec` never drifts from Rust serde types.
pub trait DomainContractType {
    const DECL: TsTypeDecl;
    const REF: TsType;
}

/// Specification of a single domain method (`domain.<domain>.<name>`).
#[derive(Clone, Copy, Debug)]
pub struct DomainMethodSpec {
    pub domain: &'static str,
    pub name: &'static str,
    pub wire_method: &'static str,
    pub kind: DomainMethodKind,
    pub target_scope: DomainTargetScope,
    pub required_grant: DomainGrant,
    pub surfaces: &'static [DomainSurface],
    pub params_type: &'static str,
    pub result_type: &'static str,
    /// For `Watch` methods, the delta push payload type name (`snapshot` uses `result_type`).
    pub watch_delta_type: Option<&'static str>,
    /// For `Watch` methods, whether slow-reader deltas carry replaceable state (`D2`).
    pub watch_replaceable: bool,
}

impl DomainMethodSpec {
    pub const fn lane(&self) -> DomainLane {
        match self.kind {
            DomainMethodKind::Query | DomainMethodKind::Watch => DomainLane::Query,
            DomainMethodKind::Mutation => DomainLane::Mutation,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DomainSpec {
    pub domain: &'static str,
    pub ts_const_prefix: &'static str,
    pub ts_interface_name: &'static str,
    pub types: &'static [TsTypeDecl],
    pub methods: &'static [DomainMethodSpec],
}

/// Maps allowed primitive/container Rust tokens to closed `TsType` descriptors at compile time.
#[macro_export]
macro_rules! __domain_ts_type {
    (String) => {
        &$crate::domains::schema::TsType::String
    };
    (bool) => {
        &$crate::domains::schema::TsType::Boolean
    };
    (u8) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "u8" }
    };
    (u16) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "u16" }
    };
    (u32) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "u32" }
    };
    (i8) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "i8" }
    };
    (i16) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "i16" }
    };
    (i32) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "i32" }
    };
    (f64) => {
        &$crate::domains::schema::TsType::SafeNumber { rust_type: "f64" }
    };
    (Option < $inner:tt >) => {
        &$crate::domains::schema::TsType::Nullable($crate::__domain_ts_type!($inner))
    };
    (Vec < $inner:tt >) => {
        &$crate::domains::schema::TsType::Array($crate::__domain_ts_type!($inner))
    };
    ($named:ident) => {
        &$crate::domains::schema::TsType::Named(stringify!($named))
    };
}

/// Single-source-of-truth macro defining a strict camelCase `deny_unknown_fields` Rust struct
/// alongside its `DomainContractType` reflection metadata for deterministic TS generation.
#[macro_export]
macro_rules! domain_struct {
    (
        pub struct $name:ident {
            $(
                #[wire($wire_name:literal)]
                pub $field:ident : $ty_tok:tt $(< $inner:tt >)?
            ),* $(,)?
        }
    ) => {
        #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        pub struct $name {
            $(
                #[serde(rename = $wire_name)]
                pub $field: $ty_tok $(< $inner >)?,
            )*
        }

        impl $crate::domains::schema::DomainContractType for $name {
            const DECL: $crate::domains::schema::TsTypeDecl =
                $crate::domains::schema::TsTypeDecl::Struct(
                    $crate::domains::schema::TsStructDecl {
                        name: stringify!($name),
                        fields: &[
                            $(
                                $crate::domains::schema::TsField {
                                    name: $wire_name,
                                    rust_type_token: stringify!($ty_tok $(< $inner >)?),
                                    ty: $crate::__domain_ts_type!($ty_tok $(< $inner >)?),
                                    optional: false,
                                },
                            )*
                        ],
                    },
                );
            const REF: $crate::domains::schema::TsType =
                $crate::domains::schema::TsType::Named(stringify!($name));
        }
    };
}
