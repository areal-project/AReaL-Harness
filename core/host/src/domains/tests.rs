use super::{
    CAPABILITY_DOMAINS_V1, DomainCallTarget, METHOD_DOMAIN_RECEIPT, METHOD_DOMAIN_UNSUBSCRIBE,
    PreQueueError, REGISTERED_DOMAINS,
    codegen::{generate_expected_files, validate_domain_specs, verify_exact_inventory},
    ping, resolve_pre_queue,
    schema::{
        DomainGrant, DomainLane, DomainMethodKind, DomainMethodSpec, DomainSpec, DomainSurface,
        DomainTargetScope, TsField, TsStructDecl, TsType, TsTypeDecl,
    },
    watch::{
        DOMAIN_WATCH_RELAY_HEADROOM_BYTES, DomainWatchFeed, DomainWatchHub,
        MAX_DOMAIN_WATCHES_PER_CONNECTION, MAX_NON_REPLACEABLE_DELTAS_PER_WATCH, WatchScopeBinding,
    },
};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;

#[test]
fn domains_codegen_is_deterministic_and_checked_in_ping_ts_matches() {
    let first = generate_expected_files(REGISTERED_DOMAINS).unwrap();
    let second = generate_expected_files(REGISTERED_DOMAINS).unwrap();
    assert_eq!(first, second);
    assert!(first.contains_key("_ping.ts"));
    let ts = &first["_ping.ts"];
    assert!(ts.contains("export const PING_DOMAIN = \"_ping\" as const;"));
    assert!(ts.contains("method: \"domain._ping.echo\""));
    assert!(ts.contains("method: \"domain._ping.get\""));
    assert!(ts.contains("method: \"domain._ping.set\""));
    assert!(ts.contains("method: \"domain._ping.watch\""));

    let out_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap()
        .join("clients/nsh/generated/domains");
    crate::sync_domain_contracts(&out_dir, true).unwrap();
}

#[test]
fn domains_codegen_check_catches_missing_drifted_and_stale_files() {
    let expected = generate_expected_files(REGISTERED_DOMAINS).unwrap();

    // Missing file rejected.
    let empty = BTreeMap::new();
    let err = verify_exact_inventory(&expected, &empty)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("missing generated domain contract `_ping.ts`"),
        "{err}"
    );

    // Drifted file rejected.
    let mut drifted = expected.clone();
    drifted
        .get_mut("_ping.ts")
        .unwrap()
        .push_str("\n// manual edit\n");
    let err = verify_exact_inventory(&expected, &drifted)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("drifted generated domain contract `_ping.ts`"),
        "{err}"
    );

    // Stale unregistered file rejected.
    let mut with_stale = expected.clone();
    with_stale.insert("stale_old_domain.ts".into(), "export const X = 1;\n".into());
    let err = verify_exact_inventory(&expected, &with_stale)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("stale unregistered file `stale_old_domain.ts`"),
        "{err}"
    );
}

#[test]
fn domains_codegen_bans_serde_json_value_open_maps_and_bare_64bit_js_numbers() {
    for banned_token in [
        "Value",
        "serde_json::Value",
        "Map<String, String>",
        "serde_json::Map<String, Value>",
        "BTreeMap<String, String>",
        "HashMap<String, u32>",
        "Vec<serde_json::Value>",
    ] {
        let ty: &'static TsType = Box::leak(Box::new(TsType::String));
        let fields: &'static [TsField] = Box::leak(Box::new([TsField {
            name: "payload",
            rust_type_token: banned_token,
            ty,
            optional: false,
        }]));
        let types: &'static [TsTypeDecl] =
            Box::leak(Box::new([TsTypeDecl::Struct(TsStructDecl {
                name: "BadOpenType",
                fields,
            })]));
        let methods: &'static [DomainMethodSpec] = Box::leak(Box::new([DomainMethodSpec {
            domain: "badopen",
            name: "read",
            wire_method: "domain.badopen.read",
            kind: DomainMethodKind::Query,
            target_scope: DomainTargetScope::HostScope,
            required_grant: DomainGrant::Observe,
            surfaces: DomainSurface::ALL,
            params_type: "BadOpenType",
            result_type: "BadOpenType",
            watch_delta_type: None,
            watch_replaceable: false,
        }]));
        let spec: &'static [DomainSpec] = Box::leak(Box::new([DomainSpec {
            domain: "badopen",
            ts_const_prefix: "BADOPEN",
            ts_interface_name: "BadOpenContract",
            types,
            methods,
        }]));
        let err = validate_domain_specs(spec).unwrap_err().to_string();
        assert!(
            err.contains("banned open JSON/map type"),
            "{banned_token}: {err}"
        );
    }

    for unsafe_int in [
        "u64",
        "i64",
        "u128",
        "i128",
        "usize",
        "isize",
        "Option<u64>",
        "Vec<i64>",
    ] {
        let ty: &'static TsType = Box::leak(Box::new(TsType::SafeNumber { rust_type: "u32" }));
        let fields: &'static [TsField] = Box::leak(Box::new([TsField {
            name: "counter",
            rust_type_token: unsafe_int,
            ty,
            optional: false,
        }]));
        let types: &'static [TsTypeDecl] =
            Box::leak(Box::new([TsTypeDecl::Struct(TsStructDecl {
                name: "BadIntType",
                fields,
            })]));
        let methods: &'static [DomainMethodSpec] = Box::leak(Box::new([DomainMethodSpec {
            domain: "badint",
            name: "read",
            wire_method: "domain.badint.read",
            kind: DomainMethodKind::Query,
            target_scope: DomainTargetScope::HostScope,
            required_grant: DomainGrant::Observe,
            surfaces: DomainSurface::ALL,
            params_type: "BadIntType",
            result_type: "BadIntType",
            watch_delta_type: None,
            watch_replaceable: false,
        }]));
        let spec: &'static [DomainSpec] = Box::leak(Box::new([DomainSpec {
            domain: "badint",
            ts_const_prefix: "BADINT",
            ts_interface_name: "BadIntContract",
            types,
            methods,
        }]));
        let err = validate_domain_specs(spec).unwrap_err().to_string();
        assert!(err.contains("bare >53-bit integer"), "{unsafe_int}: {err}");
    }
}

#[test]
fn domains_codegen_rejects_collisions_reserved_names_and_empty_surfaces() {
    // Duplicate domain registration collision.
    let dup = [ping::SPEC, ping::SPEC];
    assert!(
        validate_domain_specs(&dup)
            .unwrap_err()
            .to_string()
            .contains("duplicate domain registration")
    );

    // Reserved control name collision (`domain.receipt.*`).
    for reserved in ["receipt", "unsubscribe"] {
        let types: &'static [TsTypeDecl] =
            Box::leak(Box::new([TsTypeDecl::Struct(TsStructDecl {
                name: "ReservedInput",
                fields: &[],
            })]));
        let wire = Box::leak(format!("domain.{reserved}.read").into_boxed_str());
        let methods: &'static [DomainMethodSpec] = Box::leak(Box::new([DomainMethodSpec {
            domain: reserved,
            name: "read",
            wire_method: wire,
            kind: DomainMethodKind::Query,
            target_scope: DomainTargetScope::HostScope,
            required_grant: DomainGrant::Observe,
            surfaces: DomainSurface::ALL,
            params_type: "ReservedInput",
            result_type: "ReservedInput",
            watch_delta_type: None,
            watch_replaceable: false,
        }]));
        let spec: &'static [DomainSpec] = Box::leak(Box::new([DomainSpec {
            domain: reserved,
            ts_const_prefix: "RESERVED",
            ts_interface_name: "ReservedContract",
            types,
            methods,
        }]));
        assert!(
            validate_domain_specs(spec)
                .unwrap_err()
                .to_string()
                .contains("reserved")
        );
    }

    // Empty surfaces rejected (`B1`).
    let types: &'static [TsTypeDecl] = Box::leak(Box::new([TsTypeDecl::Struct(TsStructDecl {
        name: "NoSurfaceInput",
        fields: &[],
    })]));
    let methods: &'static [DomainMethodSpec] = Box::leak(Box::new([DomainMethodSpec {
        domain: "nosurface",
        name: "read",
        wire_method: "domain.nosurface.read",
        kind: DomainMethodKind::Query,
        target_scope: DomainTargetScope::HostScope,
        required_grant: DomainGrant::Observe,
        surfaces: &[],
        params_type: "NoSurfaceInput",
        result_type: "NoSurfaceInput",
        watch_delta_type: None,
        watch_replaceable: false,
    }]));
    let spec: &'static [DomainSpec] = Box::leak(Box::new([DomainSpec {
        domain: "nosurface",
        ts_const_prefix: "NOSURFACE",
        ts_interface_name: "NoSurfaceContract",
        types,
        methods,
    }]));
    assert!(
        validate_domain_specs(spec)
            .unwrap_err()
            .to_string()
            .contains("non-empty surfaces")
    );
}

#[test]
fn domains_closed_envelope_resolves_control_lane_before_queuing() {
    // Non-domain method returns Ok(None) untouched.
    assert!(
        resolve_pre_queue(
            &json!({"version":1,"id":"1","method":"host.status","params":{}}),
            false,
            true
        )
        .unwrap()
        .is_none()
    );

    // Unnegotiated `domainsV1` fails closed with CAPABILITY_UNAVAILABLE.
    let err = resolve_pre_queue(
        &json!({"version":1,"id":"1","method":METHOD_DOMAIN_RECEIPT,"params":{"commandId":uuid::Uuid::new_v4()}}),
        false,
        true,
    )
    .unwrap_err();
    match err {
        PreQueueError::Rpc { code, .. } => assert_eq!(code, "CAPABILITY_UNAVAILABLE"),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(CAPABILITY_DOMAINS_V1, "domainsV1");

    // `domain.receipt` and `domain.unsubscribe` always resolve to `DomainLane::Control`.
    let receipt_env = resolve_pre_queue(
        &json!({"version":1,"id":"r1","method":METHOD_DOMAIN_RECEIPT,"params":{"commandId":uuid::Uuid::new_v4()},"context":{"projectId":"proj-a"}}),
        true,
        true,
    )
    .unwrap()
    .unwrap();
    assert_eq!(receipt_env.lane, DomainLane::Control);
    assert!(matches!(
        receipt_env.target,
        DomainCallTarget::Receipt { .. }
    ));

    let unsub_env = resolve_pre_queue(
        &json!({"version":1,"id":"u1","method":METHOD_DOMAIN_UNSUBSCRIBE,"params":{"subscriptionId":"sub-1"}}),
        true,
        true,
    )
    .unwrap()
    .unwrap();
    assert_eq!(unsub_env.lane, DomainLane::Control);
    assert!(matches!(
        unsub_env.target,
        DomainCallTarget::Unsubscribe { .. }
    ));

    // Unknown extra top-level envelope key rejected (`G2` closed envelope).
    let extra_err = resolve_pre_queue(
        &json!({"version":1,"id":"e1","method":"domain._ping.echo","params":{"message":"hi"},"extra":1}),
        true,
        true,
    )
    .unwrap_err();
    match extra_err {
        PreQueueError::Rpc { code, reason, .. } => {
            assert_eq!(code, "INVALID_PARAMS");
            assert_eq!(reason, Some("unknownEnvelopeField"));
        }
        other => panic!("unexpected {other:?}"),
    }

    // Mutation without commandId rejected; Query with commandId rejected.
    assert!(
        resolve_pre_queue(
            &json!({"version":1,"id":"m1","method":"domain._ping.set","params":{"key":"k","value":"v"},"context":{"projectId":"p"}}),
            true,
            true,
        )
        .is_err()
    );
    assert!(
        resolve_pre_queue(
            &json!({"version":1,"id":"q1","method":"domain._ping.echo","params":{"message":"hi"},"commandId":uuid::Uuid::new_v4()}),
            true,
            true,
        )
        .is_err()
    );
}

#[test]
fn domains_watch_enforces_cap_baseline_before_delta_coalescing_seq_gap_and_headroom() {
    assert_eq!(DOMAIN_WATCH_RELAY_HEADROOM_BYTES, 256 * 1024);
    let hub = DomainWatchHub::default();
    let feed = DomainWatchFeed::new();
    let scope = WatchScopeBinding::Project {
        canonical_project_id: "proj-1".into(),
        caller_project_id: "proj-1".into(),
        host_generation: "gen-1".into(),
        observed_service_generation: Some("svc-1".into()),
        explicit_service_generation: Some("svc-1".into()),
    };

    // 1. Cap active + pending domain watches at MAX_DOMAIN_WATCHES_PER_CONNECTION (4).
    let spec = super::lookup_method_spec("domain._ping.watch").unwrap();
    let mut guards = Vec::new();
    for idx in 0..MAX_DOMAIN_WATCHES_PER_CONNECTION {
        let topic = format!("_ping:proj-1:key-{idx}");
        let mut pending = hub.reserve(&feed, spec, topic, scope.clone()).unwrap();
        pending.bind_baseline_seq(10).unwrap();
        guards.push(pending);
    }
    // 5th watch rejected with LIMIT_EXCEEDED!
    let fifth = hub.reserve(&feed, spec, "_ping:proj-1:key-5".into(), scope.clone());
    assert!(fifth.is_err());

    // 2. Baseline-before-delta ordering: publish seq 10 (<= baseline) and seq 11 & 12 (> baseline)
    // BEFORE `activate_after_baseline` is called — zero frames are deliverable until activation!
    let sub0 = guards[0].subscription_id().to_owned();
    hub.publish(
        "_ping:proj-1:key-0",
        10,
        &json!({"key":"key-0","value":"old","revision":10}),
    );
    hub.publish(
        "_ping:proj-1:key-0",
        11,
        &json!({"key":"key-0","value":"v11","revision":11}),
    );
    hub.publish(
        "_ping:proj-1:key-0",
        12,
        &json!({"key":"key-0","value":"v12","revision":12}),
    );
    assert!(feed.try_pop_deliverable(|_| true).is_none());

    // Activate all 4 watches after baseline response flush: sub0 immediately coalesced 11->12!
    for g in &guards {
        feed.activate_after_baseline(g.subscription_id());
    }
    let first_event = feed.try_pop_deliverable(|_| true).unwrap();
    assert_eq!(first_event.subscription_id, sub0);
    assert_eq!(first_event.event["seq"], 12);
    assert_eq!(first_event.event["payload"]["value"], "v12");

    // 3. Slow-reader replaceable-state coalescing across all 4 active watches while Relay headroom blocks flushing.
    for round in 11..=40u32 {
        for idx in 0..MAX_DOMAIN_WATCHES_PER_CONNECTION {
            hub.publish(
                &format!("_ping:proj-1:key-{idx}"),
                round,
                &json!({"key":format!("key-{idx}"),"value":format!("v{round}"),"revision":round}),
            );
        }
        // Simulated Relay channel above `< 1 MiB - 256 KiB` threshold: nothing flushes onto Relay wire!
        assert!(feed.try_pop_deliverable(|_| false).is_none());
    }
    // Once Relay drains below headroom, each of the 4 watches delivers ONLY its single coalesced latest state (`round == 40`)!
    let mut delivered = Vec::new();
    while let Some(ev) = feed.try_pop_deliverable(|_| true) {
        delivered.push((
            ev.event["payload"]["key"].as_str().unwrap().to_owned(),
            ev.event["seq"].as_u64().unwrap(),
        ));
    }
    assert_eq!(delivered.len(), 4);
    for idx in 0..MAX_DOMAIN_WATCHES_PER_CONNECTION {
        assert!(delivered.contains(&(format!("key-{idx}"), 40)));
    }

    // 4. Unsubscribe frees a slot; non-replaceable watch invalidates on SEQ_GAP and overflow!
    assert!(hub.unsubscribe(&feed, &sub0));
    let strict = DomainMethodSpec {
        watch_replaceable: false,
        ..*spec
    };
    let mut strict_watch = hub
        .reserve(&feed, &strict, "_ping:proj-1:strict".into(), scope.clone())
        .unwrap();
    let strict_id = strict_watch.subscription_id().to_owned();
    strict_watch.bind_baseline_seq(1).unwrap();
    feed.activate_after_baseline(&strict_id);
    // Skipping seq 2 -> publishing seq 3 triggers immediate SEQ_GAP invalidation!
    hub.publish("_ping:proj-1:strict", 3, &json!({"seq":3}));
    // Invalidation frame bypasses Relay data backpressure (`can_flush_bytes = false`) using reserved headroom!
    let inv = feed.try_pop_deliverable(|_| false).unwrap();
    assert!(inv.invalidated);
    assert_eq!(inv.event["event"], "domain.invalidated");
    assert_eq!(inv.event["reason"], "SEQ_GAP");
    assert_eq!(inv.event["latestSeq"], 3);
    assert_eq!(feed.active_and_pending_count(), 3);
    let mut more = hub
        .reserve(&feed, &strict, "overflow".into(), scope)
        .unwrap();
    more.bind_baseline_seq(0).unwrap();
    feed.activate_after_baseline(more.subscription_id());
    for seq in 1..=(MAX_NON_REPLACEABLE_DELTAS_PER_WATCH as u32 + 1) {
        hub.publish("overflow", seq, &json!({"seq":seq}));
    }
    assert_eq!(
        feed.try_pop_deliverable(|_| false).unwrap().event["reason"],
        "BACKPRESSURE_OVERFLOW"
    );

    hub.publish("_ping:proj-1:key-1", 42, &json!({"revision":42}));
    let gap = feed.try_pop_deliverable(|_| false).unwrap();
    assert!(gap.invalidated);
    assert_eq!(gap.event["reason"], "SEQ_GAP");

    assert_eq!(feed.active_and_pending_count(), 2);
    // 5. Disconnect teardown removes all remaining routes from hub.
    feed.clear_all(&hub);
    assert_eq!(feed.active_and_pending_count(), 0);
    assert_eq!(hub.active_route_count(), 0);
}

#[test]
fn domains_watch_pending_burst_coalesces_without_masking_source_gaps() {
    let spec = super::lookup_method_spec("domain._ping.watch").unwrap();
    let hub = DomainWatchHub::default();
    let feed = DomainWatchFeed::new();
    for gap in [false, true] {
        let scope = WatchScopeBinding::Host {
            host_generation: "gen".into(),
        };
        let (topic, _) = super::prepare_watch(spec, Some("proj"), &json!({"key":"burst"})).unwrap();
        let mut open = hub.reserve(&feed, spec, topic, scope).unwrap();
        for seq in 10..=50 {
            if seq == 31 {
                open.bind_baseline_seq(12).unwrap();
            }
            if gap && seq == 20 {
                continue;
            }
            hub.publish("_ping:proj:burst", seq, &json!({"revision":seq}));
        }
        assert!(feed.try_pop_deliverable(|_| true).is_none());
        feed.activate_after_baseline(open.subscription_id());
        let event = feed.try_pop_deliverable(|_| true).unwrap();
        if gap {
            assert_eq!(event.event["reason"], "SEQ_GAP");
        } else {
            assert_eq!(event.event["seq"], 50);
            assert_eq!(event.event["payload"]["revision"], 50);
            assert!(hub.unsubscribe(&feed, open.subscription_id()));
        }
        assert!(feed.try_pop_deliverable(|_| true).is_none());
        assert_eq!(hub.active_route_count(), 0);
    }
}

#[test]
fn domains_watch_pending_invalidation_fails_open_or_waits_for_baseline_delivery() {
    let spec = DomainMethodSpec {
        watch_replaceable: false,
        ..*super::lookup_method_spec("domain._ping.watch").unwrap()
    };
    let hub = DomainWatchHub::default();
    let feed = DomainWatchFeed::new();
    for bound in [false, true] {
        for reason in ["GRANT_CHANGED", "BACKPRESSURE_OVERFLOW", "SEQ_GAP"] {
            let scope = WatchScopeBinding::Host {
                host_generation: "gen".into(),
            };
            let mut open = hub.reserve(&feed, &spec, "topic".into(), scope).unwrap();
            if bound {
                open.bind_baseline_seq(0).unwrap();
            }
            match reason {
                "GRANT_CHANGED" => {
                    assert!(feed.invalidate_where(&hub, |_, _| Some(reason)).is_empty())
                }
                "SEQ_GAP" => hub.invalidate_sequence_gap("topic", 3),
                _ => {
                    for seq in 1..=MAX_NON_REPLACEABLE_DELTAS_PER_WATCH as u32 + 1 {
                        hub.publish("topic", seq, &json!({"revision":seq}));
                    }
                }
            }
            assert_eq!(hub.active_route_count(), 0);
            assert!(feed.try_pop_deliverable(|_| true).is_none());
            if bound {
                feed.activate_after_baseline(open.subscription_id());
                let invalid = feed.try_pop_deliverable(|_| false).unwrap();
                assert_eq!(invalid.event["event"], "domain.invalidated");
                assert_eq!(invalid.event["reason"], reason);
                assert_eq!(invalid.subscription_id, open.subscription_id());
            } else {
                assert!(open.bind_baseline_seq(0).is_err());
            }
            drop(open);
            assert!(feed.try_pop_deliverable(|_| true).is_none());
            assert_eq!(feed.active_and_pending_count(), 0);
        }
    }
}
