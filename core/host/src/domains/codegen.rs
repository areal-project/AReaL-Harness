use super::schema::{
    DomainMethodKind, DomainMethodSpec, DomainSpec, TsEnumVariant, TsField, TsType, TsTypeDecl,
};
use anyhow::{Result, bail, ensure};
use std::collections::{BTreeMap, BTreeSet};

const RESERVED_DOMAINS: &[&str] = &["receipt", "unsubscribe", "event", "invalidated"];

const BANNED_VALUE_OR_MAP_TOKENS: &[&str] = &[
    "Value",
    "serde_json::Value",
    "serde_json :: Value",
    "RawValue",
    "Map",
    "serde_json::Map",
    "serde_json :: Map",
    "BTreeMap",
    "std::collections::BTreeMap",
    "HashMap",
    "std::collections::HashMap",
    "IndexMap",
];

const BANNED_UNSAFE_JS_INT_TOKENS: &[&str] = &[
    "u64",
    "i64",
    "u128",
    "i128",
    "usize",
    "isize",
    "NonZeroU64",
    "NonZeroI64",
    "NonZeroU128",
    "NonZeroI128",
    "NonZeroUsize",
    "NonZeroIsize",
];

fn valid_domain_ident(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 {
        return false;
    }
    let rest = if bytes[0] == b'_' {
        &bytes[1..]
    } else {
        bytes
    };
    !rest.is_empty()
        && rest[0].is_ascii_lowercase()
        && rest
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

fn valid_method_ident(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 48
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn valid_ts_type_ident(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 80
        && bytes[0].is_ascii_uppercase()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric())
}

fn valid_ts_prop_ident(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn contains_token(rust_type_token: &str, needle: &str) -> bool {
    let compact: String = rust_type_token
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let needle_compact: String = needle.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == needle_compact {
        return true;
    }
    // Check delimited identifier token boundaries (e.g. `Vec<Value>`, `Option<u64>`).
    for part in compact.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != ':') {
        if part == needle_compact || part.ends_with(&format!("::{needle_compact}")) {
            return true;
        }
    }
    false
}

fn validate_field(
    domain: &str,
    owner: &str,
    field: &TsField,
    known_types: &BTreeSet<&str>,
) -> Result<()> {
    ensure!(
        valid_ts_prop_ident(field.name),
        "domain `{domain}` type `{owner}` has invalid field identifier `{}`",
        field.name
    );
    for banned in BANNED_VALUE_OR_MAP_TOKENS {
        if contains_token(field.rust_type_token, banned) {
            bail!(
                "domain `{domain}` type `{owner}.{}` uses banned open JSON/map type `{}` (RFC G2)",
                field.name,
                field.rust_type_token
            );
        }
    }
    for banned_int in BANNED_UNSAFE_JS_INT_TOKENS {
        if contains_token(field.rust_type_token, banned_int) {
            bail!(
                "domain `{domain}` type `{owner}.{}` uses bare >53-bit integer `{}` (RFC G2)",
                field.name,
                field.rust_type_token
            );
        }
    }
    validate_ts_type(domain, owner, field.name, field.ty, known_types)
}

fn validate_ts_type(
    domain: &str,
    owner: &str,
    field_name: &str,
    ty: &TsType,
    known_types: &BTreeSet<&str>,
) -> Result<()> {
    match ty {
        TsType::Boolean | TsType::String => Ok(()),
        TsType::StringLiteral(lit) => {
            ensure!(
                !lit.is_empty() && !lit.contains('"') && !lit.contains('\\') && !lit.contains('\n'),
                "domain `{domain}` type `{owner}.{field_name}` has unsafe string literal"
            );
            Ok(())
        }
        TsType::SafeNumber { rust_type } => {
            for banned_int in BANNED_UNSAFE_JS_INT_TOKENS {
                if contains_token(rust_type, banned_int) {
                    bail!(
                        "domain `{domain}` type `{owner}.{field_name}` uses bare >53-bit integer `{rust_type}` (RFC G2)"
                    );
                }
            }
            ensure!(
                matches!(
                    *rust_type,
                    "u8" | "u16" | "u32" | "i8" | "i16" | "i32" | "f32" | "f64"
                ),
                "domain `{domain}` type `{owner}.{field_name}` has unsupported numeric type `{rust_type}`"
            );
            Ok(())
        }
        TsType::Nullable(inner) | TsType::Optional(inner) | TsType::Array(inner) => {
            validate_ts_type(domain, owner, field_name, inner, known_types)
        }
        TsType::Named(name) => {
            for banned in BANNED_VALUE_OR_MAP_TOKENS {
                if contains_token(name, banned) {
                    bail!(
                        "domain `{domain}` type `{owner}.{field_name}` references banned open type `{name}` (RFC G2)"
                    );
                }
            }
            for banned_int in BANNED_UNSAFE_JS_INT_TOKENS {
                if contains_token(name, banned_int) {
                    bail!(
                        "domain `{domain}` type `{owner}.{field_name}` references bare >53-bit integer `{name}` (RFC G2)"
                    );
                }
            }
            ensure!(
                known_types.contains(name),
                "domain `{domain}` type `{owner}.{field_name}` references undeclared domain type `{name}`"
            );
            Ok(())
        }
        TsType::Forbidden { rust_type, reason } => {
            bail!(
                "domain `{domain}` type `{owner}.{field_name}` uses forbidden type `{rust_type}`: {reason} (RFC G2)"
            );
        }
    }
}

/// Validates a complete set of `DomainSpec` definitions against RFC `B1` & `G2` invariants.
pub fn validate_domain_specs(specs: &[DomainSpec]) -> Result<()> {
    let mut seen_domains = BTreeSet::new();
    let mut seen_lower_files = BTreeSet::new();
    let mut seen_wire_methods = BTreeSet::new();
    let mut seen_global_ts_types = BTreeMap::<&str, &str>::new();

    for spec in specs {
        ensure!(
            valid_domain_ident(spec.domain),
            "invalid domain identifier `{}`",
            spec.domain
        );
        ensure!(
            !RESERVED_DOMAINS.contains(&spec.domain),
            "domain `{}` collides with reserved domainsV1 control namespace",
            spec.domain
        );
        ensure!(
            seen_domains.insert(spec.domain),
            "duplicate domain registration `{}`",
            spec.domain
        );
        let lower_file = format!("{}.ts", spec.domain.to_ascii_lowercase());
        ensure!(
            seen_lower_files.insert(lower_file.clone()),
            "case-insensitive generated file collision `{lower_file}`"
        );
        ensure!(
            valid_ts_type_ident(spec.ts_interface_name),
            "domain `{}` has invalid ts_interface_name `{}`",
            spec.domain,
            spec.ts_interface_name
        );
        ensure!(
            !spec.methods.is_empty(),
            "domain `{}` must declare at least one method",
            spec.domain
        );

        let mut domain_types = BTreeSet::new();
        for decl in spec.types {
            let type_name = decl.name();
            ensure!(
                valid_ts_type_ident(type_name),
                "domain `{}` has invalid type name `{type_name}`",
                spec.domain
            );
            ensure!(
                domain_types.insert(type_name),
                "domain `{}` declares duplicate type `{type_name}`",
                spec.domain
            );
            if let Some(other_domain) = seen_global_ts_types.insert(type_name, spec.domain) {
                bail!(
                    "TS type name collision `{type_name}` across domains `{other_domain}` and `{}`",
                    spec.domain
                );
            }
        }
        if let Some(other_domain) =
            seen_global_ts_types.insert(spec.ts_interface_name, spec.domain)
        {
            bail!(
                "TS contract interface collision `{}` across domains `{other_domain}` and `{}`",
                spec.ts_interface_name,
                spec.domain
            );
        }

        for decl in spec.types {
            match decl {
                TsTypeDecl::Struct(st) => {
                    let mut field_names = BTreeSet::new();
                    for field in st.fields {
                        ensure!(
                            field_names.insert(field.name),
                            "domain `{}` struct `{}` has duplicate field `{}`",
                            spec.domain,
                            st.name,
                            field.name
                        );
                        validate_field(spec.domain, st.name, field, &domain_types)?;
                    }
                }
                TsTypeDecl::TaggedUnion(un) => {
                    ensure!(
                        valid_ts_prop_ident(un.tag_field),
                        "domain `{}` union `{}` has invalid tag field `{}`",
                        spec.domain,
                        un.name,
                        un.tag_field
                    );
                    ensure!(
                        !un.variants.is_empty(),
                        "domain `{}` union `{}` must have at least one variant",
                        spec.domain,
                        un.name
                    );
                    let mut tags = BTreeSet::new();
                    for TsEnumVariant { tag_value, fields } in un.variants {
                        ensure!(
                            !tag_value.is_empty() && tags.insert(*tag_value),
                            "domain `{}` union `{}` has duplicate or empty variant tag `{tag_value}`",
                            spec.domain,
                            un.name
                        );
                        let mut field_names = BTreeSet::new();
                        field_names.insert(un.tag_field);
                        for field in *fields {
                            ensure!(
                                field_names.insert(field.name),
                                "domain `{}` union `{}` variant `{tag_value}` has colliding field `{}`",
                                spec.domain,
                                un.name,
                                field.name
                            );
                            validate_field(spec.domain, un.name, field, &domain_types)?;
                        }
                    }
                }
            }
        }

        let mut domain_method_names = BTreeSet::new();
        for method in spec.methods {
            validate_method_spec(spec.domain, method, &domain_types)?;
            ensure!(
                domain_method_names.insert(method.name),
                "domain `{}` has duplicate method `{}`",
                spec.domain,
                method.name
            );
            ensure!(
                seen_wire_methods.insert(method.wire_method),
                "duplicate wire method `{}`",
                method.wire_method
            );
        }
    }

    Ok(())
}

fn validate_method_spec(
    expected_domain: &str,
    method: &DomainMethodSpec,
    known_types: &BTreeSet<&str>,
) -> Result<()> {
    ensure!(
        method.domain == expected_domain,
        "method `{}` mismatched domain `{}` vs `{expected_domain}`",
        method.wire_method,
        method.domain
    );
    ensure!(
        valid_method_ident(method.name),
        "domain `{expected_domain}` has invalid method name `{}`",
        method.name
    );
    let expected_wire = format!("domain.{}.{}", expected_domain, method.name);
    ensure!(
        method.wire_method == expected_wire,
        "method wire name `{}` must equal `{expected_wire}`",
        method.wire_method
    );
    ensure!(
        !method.surfaces.is_empty(),
        "method `{expected_wire}` must declare explicit non-empty surfaces (RFC B1)"
    );
    let mut unique_surfaces = BTreeSet::new();
    for s in method.surfaces {
        ensure!(
            unique_surfaces.insert(*s),
            "method `{expected_wire}` lists duplicate surface `{}`",
            s.as_str()
        );
    }
    ensure!(
        known_types.contains(method.params_type),
        "method `{expected_wire}` references undeclared params_type `{}`",
        method.params_type
    );
    ensure!(
        known_types.contains(method.result_type),
        "method `{expected_wire}` references undeclared result_type `{}`",
        method.result_type
    );
    match method.kind {
        DomainMethodKind::Watch => {
            let delta = method.watch_delta_type.ok_or_else(|| {
                anyhow::anyhow!("watch method `{expected_wire}` must declare watch_delta_type")
            })?;
            ensure!(
                known_types.contains(delta),
                "watch method `{expected_wire}` references undeclared watch_delta_type `{delta}`"
            );
        }
        DomainMethodKind::Query | DomainMethodKind::Mutation => {
            ensure!(
                method.watch_delta_type.is_none(),
                "non-watch method `{expected_wire}` must not set watch_delta_type"
            );
        }
    }
    Ok(())
}

fn render_ts_type(ty: &TsType) -> String {
    match ty {
        TsType::Boolean => "boolean".to_owned(),
        TsType::SafeNumber { .. } => "number".to_owned(),
        TsType::String => "string".to_owned(),
        TsType::StringLiteral(lit) => format!("\"{lit}\""),
        TsType::Nullable(inner) => format!("{} | null", render_ts_type(inner)),
        TsType::Optional(inner) => format!("{} | undefined", render_ts_type(inner)),
        TsType::Array(inner) => {
            let inner_s = render_ts_type(inner);
            if inner_s.contains(' ') {
                format!("ReadonlyArray<({inner_s})>")
            } else {
                format!("ReadonlyArray<{inner_s}>")
            }
        }
        TsType::Named(name) => (*name).to_owned(),
        TsType::Forbidden { .. } => "never".to_owned(),
    }
}

/// Deterministically renders a single `clients/nsh/generated/domains/<domain>.ts` module.
pub fn render_domain_ts(spec: &DomainSpec) -> Result<String> {
    let mut out = String::new();
    out.push_str("// @generated by areal-host domain contract codegen. DO NOT EDIT.\n\n");

    for decl in spec.types {
        match decl {
            TsTypeDecl::Struct(st) => {
                out.push_str(&format!("export type {} = {{\n", st.name));
                if st.fields.is_empty() {
                    out.push_str("  readonly [key: string]: never;\n");
                } else {
                    for field in st.fields {
                        let opt = if field.optional { "?" } else { "" };
                        out.push_str(&format!(
                            "  readonly {}{}: {};\n",
                            field.name,
                            opt,
                            render_ts_type(field.ty)
                        ));
                    }
                }
                out.push_str("};\n\n");
            }
            TsTypeDecl::TaggedUnion(un) => {
                out.push_str(&format!("export type {} =\n", un.name));
                for (idx, variant) in un.variants.iter().enumerate() {
                    out.push_str("  | {\n");
                    out.push_str(&format!(
                        "      readonly {}: \"{}\";\n",
                        un.tag_field, variant.tag_value
                    ));
                    for field in variant.fields {
                        let opt = if field.optional { "?" } else { "" };
                        out.push_str(&format!(
                            "      readonly {}{}: {};\n",
                            field.name,
                            opt,
                            render_ts_type(field.ty)
                        ));
                    }
                    if idx + 1 == un.variants.len() {
                        out.push_str("    };\n\n");
                    } else {
                        out.push_str("    }\n");
                    }
                }
            }
        }
    }

    out.push_str(&format!(
        "export const {}_DOMAIN = \"{}\" as const;\n\n",
        spec.ts_const_prefix, spec.domain
    ));

    out.push_str(&format!(
        "export const {}_METHODS = {{\n",
        spec.ts_const_prefix
    ));
    for m in spec.methods {
        let surfaces = m
            .surfaces
            .iter()
            .map(|s| format!("\"{}\"", s.as_str()))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!("  {}: {{\n", m.name));
        out.push_str(&format!("    method: \"{}\",\n", m.wire_method));
        out.push_str(&format!("    kind: \"{}\",\n", m.kind.as_str()));
        out.push_str(&format!("    scope: \"{}\",\n", m.target_scope.kind_str()));
        out.push_str(&format!(
            "    requiredGrant: \"{}\",\n",
            m.required_grant.as_str()
        ));
        out.push_str(&format!("    surfaces: [{surfaces}],\n"));
        if m.kind == DomainMethodKind::Watch {
            out.push_str(&format!("    replaceable: {},\n", m.watch_replaceable));
        }
        out.push_str("  },\n");
    }
    out.push_str("} as const;\n\n");

    out.push_str(&format!("export interface {} {{\n", spec.ts_interface_name));
    for m in spec.methods {
        match m.kind {
            DomainMethodKind::Query | DomainMethodKind::Mutation => {
                out.push_str(&format!(
                    "  readonly \"{}\": {{\n    readonly kind: \"{}\";\n    readonly scope: \"{}\";\n    readonly params: {};\n    readonly result: {};\n  }};\n",
                    m.wire_method,
                    m.kind.as_str(),
                    m.target_scope.kind_str(),
                    m.params_type,
                    m.result_type
                ));
            }
            DomainMethodKind::Watch => {
                let delta = m.watch_delta_type.unwrap_or(m.result_type);
                out.push_str(&format!(
                    "  readonly \"{}\": {{\n    readonly kind: \"watch\";\n    readonly scope: \"{}\";\n    readonly params: {};\n    readonly snapshot: {};\n    readonly delta: {};\n  }};\n",
                    m.wire_method,
                    m.target_scope.kind_str(),
                    m.params_type,
                    m.result_type,
                    delta
                ));
            }
        }
    }
    out.push_str("}\n");

    Ok(out)
}

/// Generates the complete deterministic map `<domain>.ts -> content` for all registered domains.
pub fn generate_expected_files(specs: &[DomainSpec]) -> Result<BTreeMap<String, String>> {
    validate_domain_specs(specs)?;
    let mut files = BTreeMap::new();
    for spec in specs {
        let filename = format!("{}.ts", spec.domain);
        let content = render_domain_ts(spec)?;
        files.insert(filename, content);
    }
    Ok(files)
}

/// Verifies exact file inventory (`--check` mode): catches missing, drifted, and stale files (`G2`).
pub fn verify_exact_inventory(
    expected: &BTreeMap<String, String>,
    actual: &BTreeMap<String, String>,
) -> Result<()> {
    let mut problems = Vec::new();
    for key in expected.keys().chain(actual.keys()).collect::<BTreeSet<_>>() {
        match (expected.get(key), actual.get(key)) {
            (Some(_), None) => problems.push(format!("missing generated domain contract `{key}`")),
            (None, Some(_)) => problems.push(format!("stale unregistered file `{key}`")),
            (Some(exp), Some(act)) if exp != act => {
                problems.push(format!("drifted generated domain contract `{key}`"))
            }
            _ => {}
        }
    }
    if !problems.is_empty() {
        bail!(
            "domain contract --check failed:\n  - {}",
            problems.join("\n  - ")
        );
    }
    Ok(())
}
