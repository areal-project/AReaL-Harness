use super::{
    DomainExecutionContext, DomainHandlerError, PreparedWatch,
    schema::{
        DomainContractType, DomainGrant, DomainMethodKind, DomainMethodSpec, DomainSpec,
        DomainSurface, DomainTargetScope,
    },
};
use serde_json::Value;

crate::domain_struct! { pub struct BookmarkListParams {} }

crate::domain_struct! {
    pub struct BookmarkUpsertParams {
        #[wire("bookmarkId")]
        pub bookmark_id: String,
        #[wire("filePath")]
        pub file_path: String,
        #[wire("lineNumber")]
        pub line_number: Option<u32>,
        #[wire("label")]
        pub label: String,
        #[wire("note")]
        pub note: String,
    }
}

crate::domain_struct! {
    pub struct BookmarkRemoveParams {
        #[wire("bookmarkId")]
        pub bookmark_id: String,
    }
}

crate::domain_struct! {
    pub struct Bookmark {
        #[wire("bookmarkId")]
        pub bookmark_id: String,
        #[wire("filePath")]
        pub file_path: String,
        #[wire("lineNumber")]
        pub line_number: Option<u32>,
        #[wire("label")]
        pub label: String,
        #[wire("note")]
        pub note: String,
        #[wire("updatedAtMs")]
        pub updated_at_ms: String,
        #[wire("revision")]
        pub revision: u32,
    }
}

crate::domain_struct! {
    pub struct BookmarkSnapshot {
        #[wire("bookmarks")]
        pub bookmarks: Vec<Bookmark>,
        #[wire("revision")]
        pub revision: u32,
    }
}

// Keep the journal receipt bounded and free of other bookmarks' notes.
crate::domain_struct! {
    pub struct BookmarkMutationResult {
        #[wire("bookmarkId")]
        pub bookmark_id: String,
        #[wire("revision")]
        pub revision: u32,
    }
}

const fn method(
    name: &'static str,
    wire_method: &'static str,
    kind: DomainMethodKind,
    params_type: &'static str,
) -> DomainMethodSpec {
    let mutation = matches!(kind, DomainMethodKind::Mutation);
    let watch = matches!(kind, DomainMethodKind::Watch);
    DomainMethodSpec {
        domain: "bookmarks",
        name,
        wire_method,
        kind,
        target_scope: DomainTargetScope::ProjectScope {
            require_live_service: false,
        },
        required_grant: if mutation {
            DomainGrant::Submit
        } else {
            DomainGrant::Observe
        },
        surfaces: DomainSurface::ALL,
        params_type,
        result_type: if mutation {
            "BookmarkMutationResult"
        } else {
            "BookmarkSnapshot"
        },
        watch_delta_type: if watch {
            Some("BookmarkSnapshot")
        } else {
            None
        },
        watch_replaceable: watch,
    }
}

pub const SPEC: DomainSpec = DomainSpec {
    domain: "bookmarks",
    ts_const_prefix: "BOOKMARKS",
    ts_interface_name: "BookmarksDomainContract",
    types: &[
        BookmarkListParams::DECL,
        BookmarkUpsertParams::DECL,
        BookmarkRemoveParams::DECL,
        Bookmark::DECL,
        BookmarkSnapshot::DECL,
        BookmarkMutationResult::DECL,
    ],
    methods: &[
        method(
            "list",
            "domain.bookmarks.list",
            DomainMethodKind::Query,
            "BookmarkListParams",
        ),
        method(
            "upsert",
            "domain.bookmarks.upsert",
            DomainMethodKind::Mutation,
            "BookmarkUpsertParams",
        ),
        method(
            "remove",
            "domain.bookmarks.remove",
            DomainMethodKind::Mutation,
            "BookmarkRemoveParams",
        ),
        method(
            "watch",
            "domain.bookmarks.watch",
            DomainMethodKind::Watch,
            "BookmarkListParams",
        ),
    ],
};

fn invalid() -> DomainHandlerError {
    DomainHandlerError::Rejected {
        code: "INVALID_PARAMS",
        message: "invalid bookmark parameters".into(),
    }
}

fn parse<T: serde::de::DeserializeOwned>(raw: &Value) -> Result<T, DomainHandlerError> {
    serde_json::from_value(raw.clone()).map_err(|_| invalid())
}

pub(super) fn prepare_mutation_target(
    name: &str,
    raw: &Value,
) -> Result<(Value, Option<String>), DomainHandlerError> {
    let (id, canonical) = match name {
        "upsert" => {
            let p: BookmarkUpsertParams = parse(raw)?;
            let path = &p.file_path;
            if path.trim().is_empty()
                || path.len() > 4096
                || path.contains('\\')
                || path.as_bytes().get(1) == Some(&b':')
                || path.chars().any(char::is_control)
                || path.split('/').any(|part| matches!(part, "" | "." | ".."))
                || p.line_number == Some(0)
                || p.label.chars().count() > 160
                || p.note.chars().count() > 2000
            {
                return Err(invalid());
            }
            (p.bookmark_id.clone(), serde_json::to_value(p))
        }
        "remove" => {
            let p: BookmarkRemoveParams = parse(raw)?;
            (p.bookmark_id.clone(), serde_json::to_value(p))
        }
        _ => return Err(invalid()),
    };
    if id.len() > 128
        || !id.bytes().any(|b| b.is_ascii_alphanumeric())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(invalid());
    }
    Ok((
        canonical.map_err(|_| invalid())?,
        Some(format!("bookmark:{id}")),
    ))
}

fn topic(project: &str) -> String {
    format!("bookmarks:{project}")
}

pub(super) fn prepare_watch(
    project: Option<&str>,
    raw: &Value,
) -> Result<(String, PreparedWatch), DomainHandlerError> {
    parse::<BookmarkListParams>(raw)?;
    Ok((
        topic(project.ok_or_else(invalid)?),
        PreparedWatch::Bookmarks,
    ))
}

pub(super) fn snapshot(
    ctx: &DomainExecutionContext<'_>,
) -> Result<(u32, Value), DomainHandlerError> {
    let project = ctx.canonical_project_id.ok_or_else(invalid)?;
    let list = ctx
        .store
        .bookmarks(project)
        .map_err(DomainHandlerError::Indeterminate)?;
    Ok((list.revision, serde_json::to_value(list).unwrap()))
}

pub(super) fn list(
    ctx: &DomainExecutionContext<'_>,
    raw: &Value,
) -> Result<Value, DomainHandlerError> {
    parse::<BookmarkListParams>(raw)?;
    Ok(snapshot(ctx)?.1)
}

pub(super) fn mutate(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    raw: &Value,
) -> Result<Value, DomainHandlerError> {
    let project = ctx.canonical_project_id.ok_or_else(invalid)?;
    let (id, change) = match name {
        "upsert" => {
            let p: BookmarkUpsertParams = parse(raw)?;
            (p.bookmark_id.clone(), Some(p))
        }
        "remove" => (parse::<BookmarkRemoveParams>(raw)?.bookmark_id, None),
        _ => return Err(invalid()),
    };
    let (revision, changed) = ctx
        .store
        .change_bookmark(project, &id, change.as_ref())
        .map_err(DomainHandlerError::Indeterminate)?;
    if changed {
        ctx.watches
            .publish(&topic(project), revision, &snapshot(ctx)?.1);
    }
    Ok(serde_json::to_value(BookmarkMutationResult {
        bookmark_id: id,
        revision,
    })
    .unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_before_admission_and_canonicalizes_omitted_line() {
        let valid = json!({"bookmarkId":"slug-1","filePath":"src/入口.rs","label":"字".repeat(160),"note":"🦀".repeat(2000)});
        let canonical = prepare_mutation_target("upsert", &valid).unwrap();
        let mut explicit = valid.clone();
        explicit["lineNumber"] = Value::Null;
        assert_eq!(
            prepare_mutation_target("upsert", &explicit).unwrap(),
            canonical
        );
        for (field, value) in [
            ("filePath", json!("")),
            ("filePath", json!("/tmp/x")),
            ("filePath", json!("a/../b")),
            ("filePath", json!("C:\\code")),
            ("filePath", json!("..\\file")),
            ("lineNumber", json!(0)),
            ("lineNumber", json!(-1)),
            ("lineNumber", json!(4294967296_u64)),
            ("label", json!("字".repeat(161))),
            ("note", json!("🦀".repeat(2001))),
            ("bookmarkId", json!("")),
            ("bookmarkId", json!("a:b")),
            ("extra", json!(true)),
        ] {
            let mut params = valid.clone();
            params[field] = value;
            assert!(
                matches!(
                    prepare_mutation_target("upsert", &params),
                    Err(DomainHandlerError::Rejected {
                        code: "INVALID_PARAMS",
                        ..
                    })
                ),
                "{field}"
            );
        }
        assert!(prepare_mutation_target("remove", &json!({"bookmarkId":"../x"})).is_err());
    }
}
