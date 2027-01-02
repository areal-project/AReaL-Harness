use super::*;
use crate::gateway::wire as remote_wire;
use std::time::Duration;
use tokio_util::compat::TokioAsyncReadCompatExt;

fn register_fixture_project(host: &Host, project_id: &str, service_gen: Option<&str>) {
    let dir = host.home.join("projects").join(project_id);
    std::fs::create_dir_all(&dir).unwrap();
    let registration = crate::ProjectRegistration {
        project_id: project_id.to_owned(),
        workspace: dir.clone(),
        data_dir: dir.join("state"),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    let mut slot = crate::server::Slot::imported(registration);
    if let Some(sgen) = service_gen {
        slot.state = "ready".into();
        slot.service = Some(areal_protocol::service::Service {
            identity: areal_protocol::service::Identity {
                protocol_version: 1,
                service_id: format!("svc-{project_id}"),
                generation: sgen.to_owned(),
                workspace: dir.clone(),
                data_dir: dir.join("state"),
                config_fingerprint: "fp".into(),
            },
            owner: Some(areal_protocol::service::Owner::Host {
                host_id: host.identity.host_id.clone(),
                generation: host.identity.generation.clone(),
            }),
            endpoint: "ws://127.0.0.1:1/".into(),
            web_url: String::new(),
            auth_file: dir.join("core.auth"),
            log_file: dir.join("core.log"),
            host_pid: std::process::id(),
            core_pid: std::process::id(),
            state: areal_protocol::service::State::Ready,
        });
    }
    host.slots.borrow_mut().insert(project_id.to_owned(), slot);
}

#[tokio::test(flavor = "current_thread")]
async fn native_nsh_ticket_uses_web_domain_grants() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let host = &fixture.host;
            register_fixture_project(host, "proj-a", Some("svc-gen-1"));
            let mut parent = nsh_parent(host).await;
            let issued = nsh_control(
                &mut parent,
                "web.nativeNshTicket",
                json!({"expectedGeneration":host.identity.generation}),
            )
            .await;
            let ticket: LocalWebTicketResult =
                serde_json::from_value(issued["result"].clone()).unwrap();
            let mut socket = connect(&ticket, NSH_ORIGIN).await;
            let mut handshake = hello(&ticket);
            handshake["params"]["capabilities"] =
                json!(["gui-read-v1", "gui-write-v1", "domainsV1"]);
            write(&mut socket, handshake).await;
            assert!(read(&mut socket).await["result"].is_object());
            write(
                &mut socket,
                json!({"version":1,"id":"echo","method":"domain._ping.echo",
                    "params":{"message":"nsh"}}),
            )
            .await;
            let echo = read(&mut socket).await;
            assert_eq!(echo["result"]["message"], "nsh", "{echo}");
            let command = uuid::Uuid::new_v4().to_string();
            let context = json!({"projectId":"proj-a"});
            write(
                &mut socket,
                json!({"version":1,"id":"set","method":"domain._ping.set",
                    "params":{"key":"nsh","value":"value"},"context":context,"commandId":command}),
            )
            .await;
            let set = read(&mut socket).await;
            assert_eq!(set["result"]["revision"], 1, "{set}");
            write(
                &mut socket,
                json!({"version":1,"id":"receipt","method":"domain.receipt",
                    "params":{"commandId":command},"context":context}),
            )
            .await;
            let receipt = read(&mut socket).await;
            assert_eq!(receipt["result"]["admissionState"], "accepted", "{receipt}");
            assert_eq!(receipt["result"]["target"], "pingKey:nsh");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn domains_v1_keeps_legacy_arrays_untouched_and_control_lane_beats_command_saturation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            register_fixture_project(&fixture.host, "proj-a", Some("svc-gen-1"));
            let client = fixture.client().await;

            // 1. Legacy client without `domainsV1`: exact baseline hello arrays untouched, domain.* rejected.
            let t_legacy = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut s_legacy = connect(&t_legacy, ELECTRON_ORIGIN).await;
            write(
                &mut s_legacy,
                json!({
                    "version": 1,
                    "id": "hello-legacy",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "gui-write-v1"],
                        "ticket": t_legacy.ticket,
                        "expectedGeneration": t_legacy.generation
                    }
                }),
            )
            .await;
            let legacy_hello = read(&mut s_legacy).await["result"].clone();

            // 2. DomainsV1 client: `methods` and `writeMethods` arrays are 100% IDENTICAL to legacy!
            let t_dom = client.web_ticket(NSH_ORIGIN).await.unwrap();
            let mut s_dom = connect(&t_dom, NSH_ORIGIN).await;
            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "hello-dom",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "gui-write-v1", "domainsV1"],
                        "ticket": t_dom.ticket,
                        "expectedGeneration": t_dom.generation
                    }
                }),
            )
            .await;
            let dom_hello = read(&mut s_dom).await["result"].clone();
            assert_eq!(dom_hello["methods"], legacy_hello["methods"]);
            assert_eq!(dom_hello["writeMethods"], legacy_hello["writeMethods"]);
            assert!(
                dom_hello["negotiatedCapabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("domainsV1"))
            );

            // Legacy connection cannot call domain methods.
            write(
                &mut s_legacy,
                json!({"version":1,"id":"unneg","method":"domain._ping.echo","params":{"message":"hi"}}),
            )
            .await;
            assert_eq!(
                read(&mut s_legacy).await["error"]["code"],
                "CAPABILITY_UNAVAILABLE"
            );

            // 3. Establish a watch and a settled mutation receipt BEFORE saturating the command lane.
            let pre_cmd = uuid::Uuid::new_v4().to_string();
            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "set-0",
                    "method": "domain._ping.set",
                    "params": { "key": "alpha", "value": "v1" },
                    "context": { "projectId": "proj-a", "serviceGeneration": "svc-gen-1" },
                    "commandId": pre_cmd
                }),
            )
            .await;
            let set_res = read(&mut s_dom).await;
            assert_eq!(set_res["result"]["revision"], 1, "{set_res}");

            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "watch-0",
                    "method": "domain._ping.watch",
                    "params": { "key": "alpha" },
                    "context": { "projectId": "proj-a", "serviceGeneration": "svc-gen-1" }
                }),
            )
            .await;
            let watch_res = read(&mut s_dom).await;
            let sub_id = watch_res["result"]["subscriptionId"]
                .as_str()
                .unwrap()
                .to_owned();
            assert_eq!(watch_res["result"]["snapshot"]["value"], "v1");

            // 4. Saturate the command lane (`MAX_PENDING_COMMANDS == 16`):
            // Pause the 1st mutation in-flight and queue 15 more behind it so a 17th mutation hits CAPACITY_EXCEEDED.
            let (pause_tx, pause_rx) = oneshot::channel();
            *fixture.host.loopback.pause_domain_mutation.borrow_mut() = Some(pause_tx);

            for i in 0..MAX_PENDING_COMMANDS {
                let cid = uuid::Uuid::new_v4().to_string();
                write(
                    &mut s_dom,
                    json!({
                        "version": 1,
                        "id": format!("sat-{i}"),
                        "method": "domain._ping.set",
                        "params": { "key": "sat", "value": format!("val-{i}") },
                        "context": { "projectId": "proj-a", "serviceGeneration": "svc-gen-1" },
                        "commandId": cid
                    }),
                )
                .await;
                if i == 0 {
                    // Wait until the 1st mutation is actively holding the command slot.
                    tokio::task::yield_now().await;
                }
            }
            let release_first_mutation = pause_rx.await.unwrap();

            // Prove command lane is 100% saturated: 17th mutation is rejected with `commandQueueFull`.
            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "sat-overflow",
                    "method": "domain._ping.set",
                    "params": { "key": "sat", "value": "overflow" },
                    "context": { "projectId": "proj-a", "serviceGeneration": "svc-gen-1" },
                    "commandId": uuid::Uuid::new_v4()
                }),
            )
            .await;
            let overflow = read(&mut s_dom).await;
            assert_eq!(overflow["id"], "sat-overflow");
            assert_eq!(overflow["error"]["code"], "CAPACITY_EXCEEDED");
            assert_eq!(overflow["error"]["reason"], "commandQueueFull");

            // 5. Under 100% command saturation, `domain.receipt` and `domain.unsubscribe` resolve
            // BEFORE lane queuing into the reserved Control lane and return IMMEDIATELY (`G2`)!
            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "ctrl-receipt",
                    "method": "domain.receipt",
                    "params": { "commandId": pre_cmd },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            let receipt_during_sat = read(&mut s_dom).await;
            assert_eq!(receipt_during_sat["id"], "ctrl-receipt");
            assert_eq!(receipt_during_sat["result"]["admissionState"], "accepted");
            assert_eq!(receipt_during_sat["result"]["result"]["value"], "v1");

            write(
                &mut s_dom,
                json!({
                    "version": 1,
                    "id": "ctrl-unsub",
                    "method": "domain.unsubscribe",
                    "params": { "subscriptionId": sub_id }
                }),
            )
            .await;
            let unsub_during_sat = read(&mut s_dom).await;
            assert_eq!(unsub_during_sat["id"], "ctrl-unsub");
            assert_eq!(unsub_during_sat["result"]["closed"], true);

            // Release the saturated command lane and drain the 16 queued mutations cleanly.
            let _ = release_first_mutation.send(());
            for _ in 0..MAX_PENDING_COMMANDS {
                let done = read(&mut s_dom).await;
                assert!(done["result"]["revision"].as_u64().unwrap() >= 1, "{done}");
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn domains_journal_enforces_readonly_conflict_reject_known_unknown_and_grant_change_restart()
{
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = Rc::new(tempfile::tempdir().unwrap());
            let mut fixture = Fixture::start_in(root.clone()).await;
            register_fixture_project(&fixture.host, "proj-a", Some("svc-gen-1"));
            register_fixture_project(&fixture.host, "proj-b", Some("svc-gen-b"));
            let client = fixture.client().await;

            // 1. Read-only connection (`gui-read-v1` + `domainsV1`, no `gui-write-v1`) rejects Mutation at admission with 0 journal writes.
            let t_ro = client.web_ticket(NSH_ORIGIN).await.unwrap();
            let mut s_ro = connect(&t_ro, NSH_ORIGIN).await;
            write(
                &mut s_ro,
                json!({
                    "version": 1,
                    "id": "hello-ro",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "domainsV1"],
                        "ticket": t_ro.ticket,
                        "expectedGeneration": t_ro.generation
                    }
                }),
            )
            .await;
            let ro_hello = read(&mut s_ro).await["result"].clone();
            assert!(
                ro_hello["negotiatedCapabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("domainsV1"))
            );
            let ro_cmd = uuid::Uuid::new_v4().to_string();
            write(
                &mut s_ro,
                json!({
                    "version": 1,
                    "id": "ro-mut",
                    "method": "domain._ping.set",
                    "params": { "key": "k", "value": "v" },
                    "context": { "projectId": "proj-a" },
                    "commandId": ro_cmd
                }),
            )
            .await;
            let ro_err = read(&mut s_ro).await;
            assert_eq!(ro_err["error"]["code"], "FORBIDDEN");
            assert_eq!(ro_err["error"]["reason"], "readOnly");
            assert_eq!(ro_err["error"]["submissionUnknown"], false);

            // Verify 0 journal records were written for the rejected readOnly mutation.
            write(
                &mut s_ro,
                json!({
                    "version": 1,
                    "id": "ro-check",
                    "method": "domain.receipt",
                    "params": { "commandId": ro_cmd },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            assert_eq!(
                read(&mut s_ro).await["result"]["admissionState"],
                "notFound"
            );

            // 2. Writable connection: execute mutation, then test `reject_known` (identical payload)
            // vs `CONFLICT` (mutated payload / mutated target) with 0 second execution!
            let t_rw = client.web_ticket(NSH_ORIGIN).await.unwrap();
            let mut s_rw = connect(&t_rw, NSH_ORIGIN).await;
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "hello-rw",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "gui-write-v1", "domainsV1"],
                        "ticket": t_rw.ticket,
                        "expectedGeneration": t_rw.generation
                    }
                }),
            )
            .await;
            let _ = read(&mut s_rw).await;

            let cmd_1 = uuid::Uuid::new_v4().to_string();
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "mut-1",
                    "method": "domain._ping.set",
                    "params": { "key": "item", "value": "first" },
                    "context": { "projectId": "proj-a" },
                    "commandId": cmd_1
                }),
            )
            .await;
            let first = read(&mut s_rw).await;
            assert_eq!(first["result"]["revision"], 1);

            // Same commandId + identical payload -> `reject_known` with 0 execution (revision stays 1!).
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "mut-dup",
                    "method": "domain._ping.set",
                    "params": { "value": "first", "key": "item" },
                    "context": { "projectId": "proj-a" },
                    "commandId": cmd_1
                }),
            )
            .await;
            let dup = read(&mut s_rw).await;
            assert_eq!(dup["error"]["reason"], "rejectKnown");
            assert_eq!(dup["error"]["submissionUnknown"], true);

            // Same commandId + mutated payload -> `CONFLICT` (`payloadConflict`, `submissionUnknown: false`) with 0 execution!
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "mut-conflict",
                    "method": "domain._ping.set",
                    "params": { "key": "item", "value": "mutated" },
                    "context": { "projectId": "proj-a" },
                    "commandId": cmd_1
                }),
            )
            .await;
            let conflict = read(&mut s_rw).await;
            assert_eq!(conflict["error"]["code"], "CONFLICT");
            assert_eq!(conflict["error"]["reason"], "payloadConflict");
            assert_eq!(conflict["error"]["submissionUnknown"], false);

            // Reread proves 0 second execution occurred (`value == "first"`, `revision == 1`)!
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "get-1",
                    "method": "domain._ping.get",
                    "params": { "key": "item" },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            let reread = read(&mut s_rw).await;
            assert_eq!(reread["result"]["value"], "first");
            assert_eq!(reread["result"]["revision"], 1);

            // Same commandId in a DIFFERENT canonical scope (`proj-b`) is completely isolated!
            write(
                &mut s_rw,
                json!({
                    "version": 1,
                    "id": "mut-proj-b",
                    "method": "domain._ping.set",
                    "params": { "key": "item", "value": "in-b" },
                    "context": { "projectId": "proj-b" },
                    "commandId": cmd_1
                }),
            )
            .await;
            assert_eq!(read(&mut s_rw).await["result"]["value"], "in-b");

            // 3. Incomplete / crashed pending journal entry preserves `UNKNOWN` across Host restart!
            let crashed_cmd = uuid::Uuid::new_v4().to_string();
            {
                use crate::server::workbench_submissions::domain_journal::{
                    DomainSubmissionBinding, DomainSubmissionKey, admit_domain_mutation,
                    canonical_payload_sha256,
                };
                let key =
                    DomainSubmissionKey::new("local-desktop", "project:proj-a", &crashed_cmd)
                        .unwrap();
                let binding = DomainSubmissionBinding {
                    domain: "_ping".into(),
                    method: "domain._ping.set".into(),
                    target: Some("pingKey:crashed".into()),
                    canonical_payload_sha256: canonical_payload_sha256(
                        &json!({"key":"crashed","value":"v"}),
                    )
                    .unwrap(),
                    required_grant: crate::domains::schema::DomainGrant::Submit,
                    execution_identity: json!({"hostId":fixture.host.identity.host_id,"hostGeneration":fixture.host.identity.generation,"surface":"nativeDesktopLoopback"}),
                };
                assert!(!fixture.host.stop_admission.busy());
                let admission = admit_domain_mutation(&fixture.host, false, &key, &binding)
                    .await
                    .unwrap();
                tokio::task::yield_now().await;
                assert!(fixture.host.stop_admission.busy());
                drop(admission);
                assert!(!fixture.host.stop_admission.busy());
            }

            // Simulate Host restart on the same home directory!
            drop(s_ro);
            drop(s_rw);
            fixture.tasks.abort_all();
            drop(fixture);

            let restarted = Fixture::start_in(root.clone()).await;
            register_fixture_project(&restarted.host, "proj-a", Some("svc-gen-2"));
            let t_after = restarted
                .client()
                .await
                .web_ticket(NSH_ORIGIN)
                .await
                .unwrap();
            let mut s_after = connect(&t_after, NSH_ORIGIN).await;
            write(
                &mut s_after,
                json!({
                    "version": 1,
                    "id": "hello-after",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "domainsV1"],
                        "ticket": t_after.ticket,
                        "expectedGeneration": t_after.generation
                    }
                }),
            )
            .await;
            let _ = read(&mut s_after).await;

            // Settled `cmd_1` recovers `accepted` across restart; unsettled `crashed_cmd` preserves `unknown`!
            write(
                &mut s_after,
                json!({
                    "version": 1,
                    "id": "rec-settled",
                    "method": "domain.receipt",
                    "params": { "commandId": cmd_1 },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            let rec_settled = read(&mut s_after).await;
            assert_eq!(rec_settled["result"]["admissionState"], "accepted");
            assert_eq!(rec_settled["result"]["submissionUnknown"], false);
            let binding = &rec_settled["result"];
            assert!(binding["target"].is_string());
            assert_eq!(binding["target"], "pingKey:item");
            let sha = binding["payloadSha256"].as_str().unwrap();
            assert_eq!(sha.len(), 64);
            assert!(sha.bytes().all(|b| b.is_ascii_hexdigit()));
            assert_eq!(sha, storage::digest(br#"{"key":"item","value":"first"}"#));

            write(
                &mut s_after,
                json!({
                    "version": 1,
                    "id": "rec-crashed",
                    "method": "domain.receipt",
                    "params": { "commandId": crashed_cmd },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            let rec_crashed = read(&mut s_after).await;
            assert_eq!(rec_crashed["result"]["admissionState"], "unknown");
            assert_eq!(rec_crashed["result"]["submissionUnknown"], true);

            // Durable SQLite `_ping` state also survived Host restart!
            write(
                &mut s_after,
                json!({
                    "version": 1,
                    "id": "get-after",
                    "method": "domain._ping.get",
                    "params": { "key": "item" },
                    "context": { "projectId": "proj-a" }
                }),
            )
            .await;
            assert_eq!(read(&mut s_after).await["result"]["value"], "first");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn domains_remote_grants_aliases_revoke_and_relay_headroom() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = Rc::new(tempfile::tempdir().unwrap());
            let mut fixture = Fixture::start_in(root.clone()).await;
            register_fixture_project(&fixture.host, "canonical-proj-a", Some("svc-a1"));
            register_fixture_project(&fixture.host, "canonical-proj-b", Some("svc-b1"));

            // Configure remote gateway identity, source project alias bindings (`canonical-proj-a` -> `alias-a`,
            // `canonical-proj-b` -> `alias-b`), and grant peer ONLY access to `alias-a` with `["observe", "submit"]`.
            let host_kp = libp2p_identity::Keypair::ed25519_from_bytes([21; 32]).unwrap();
            let host_id_b64 = base64::engine::general_purpose::STANDARD
                .encode(host_kp.to_protobuf_encoding().unwrap());
            let peer_kp = libp2p_identity::Keypair::ed25519_from_bytes([22; 32]).unwrap();
            let peer_id_str = peer_kp.public().to_peer_id().to_string();
            let peer_identity = remote_wire::Identity::from_base64(
                &base64::engine::general_purpose::STANDARD
                    .encode(peer_kp.to_protobuf_encoding().unwrap()),
            )
            .unwrap();
            let host_identity = Rc::new(remote_wire::Identity::from_base64(&host_id_b64).unwrap());

            let host = &fixture.host;
            let source = crate::workbench_owner::Source {
                profile: root.path().join("profile"),
                core_home: root.path().join("legacy-core"),
                legacy_service_home: root.path().join("legacy-service"),
            };
            storage::private_dir(&source.profile).unwrap();
            storage::private_dir(&source.core_home).unwrap();

            host.registry.register_fixture(&source);
            let source = host.registry.source(source, &[]).unwrap()["sourceId"]
                .as_str()
                .unwrap()
                .to_owned();
            let alias_for = |id: &str| {
                let registration = host.slots.borrow()[id].registration.clone();
                let launch_dir = host
                    .home
                    .join("host/launch")
                    .join(storage::digest(id.as_bytes()));
                storage::private_dir(&launch_dir).unwrap();
                storage::write(
                    &launch_dir.join("inputs.json"),
                    &crate::LaunchInputs {
                        workspace: registration.workspace.clone(),
                        cwd: registration.workspace.clone(),
                        config_home: host.home.clone(),
                        homedir: None,
                        config_path: None,
                        deployment_path: None,
                        schedule_preparation: None,
                        environment: Default::default(),
                        credential_names: vec![],
                        options: Default::default(),
                    },
                )
                .unwrap();
                host.registry
                    .remote_projects(&source, &[registration])
                    .unwrap()
                    .remove(0)
            };
            let alias_a = alias_for("canonical-proj-a");
            let alias_b = alias_for("canonical-proj-b");
            let aliases = vec![alias_a.clone(), alias_b.clone()];
            let config = json!({"identity":host_id_b64,"directEnabled":true,"deviceGrants":[{"devicePeerId":peer_id_str,"status":"active","revision":1,"capabilities":["observe","submit"],"projectIds":[alias_a]}]});
            host.remote
                .dispatch(
                    "remote.acquire",
                    json!({"sourceId":source}),
                    "fixture",
                    &host.identity.generation,
                    &host.registry,
                    &aliases,
                )
                .unwrap();
            host.remote.dispatch("remote.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"expectedRevision":0,"sourceId":source,"config":config}), "fixture", &host.identity.generation, &host.registry, &aliases).unwrap();
            host.remote.disconnect("fixture");
            host.remote.handoff(json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"sourceId":source,"expectedRevision":1}), &host.identity, &host.registry).unwrap();

            *host.gateway.generation.borrow_mut() = "gw-gen-1".into();
            let set_remote_grant = move |host: &Host, revision: u64, caps: Vec<&str>| {
                let snapshot = host.remote.snapshot(&host.registry).unwrap();
                let mut config = snapshot["config"].clone();
                config["deviceGrants"][0]["revision"] = json!(revision);
                config["deviceGrants"][0]["capabilities"] = json!(caps);
                host.remote.dispatch("remote.gateway.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"expectedRevision":snapshot["revision"],"sourceId":source,"config":config}),"fixture",&host.identity.generation,&host.registry,&aliases).unwrap();
            };
            let connect_remote = |host: Rc<Host>, kind| {
                let host_identity = host_identity.clone();
                let peer_identity = remote_wire::Identity::from_base64(
                    &base64::engine::general_purpose::STANDARD
                        .encode(peer_kp.to_protobuf_encoding().unwrap()),
                )
                .unwrap();
                async move {
                    let snap = host.remote.snapshot_async(&host.registry).await.unwrap();

                    let transport =
                        crate::server::gateway_owner::transport_key(&snap["config"], kind);
                    let admission = crate::server::gateway_owner::Admission {
                        generation: "gw-gen-1".into(),
                        kind,
                        transport,
                        close: Rc::new(|| {}),
                    };
                    let (server, client) = tokio::io::duplex(65536);
                    tokio::task::spawn_local(crate::server::gateway_owner::session::Session::run(
                        host,
                        server.compat(),
                        host_identity.clone(),
                        admission,
                    ));
                    let mut ch = remote_wire::authenticate(
                        client.compat(),
                        &peer_identity,
                        Some(host_identity.peer()),
                        remote_wire::WireLimits::default(),
                    )
                    .await
                    .unwrap();
                    let hello = json!({
                        "method": "hello",
                        "apiVersion": "areal.remote.v2",
                        "clientVersion": "1.0",
                        "displayName": "iOS NSH",
                        "clientKind": "ios",
                        "capabilities": ["domainsV1"],
                    });
                    remote_wire::write_json(
                        &mut ch.stream,
                        &serde_json::to_vec(&hello).unwrap(),
                        ch.limits,
                    )
                    .await
                    .unwrap();
                    ch.limits = remote_wire::WireLimits::authenticated();
                    let ready_bytes = remote_wire::read_json(&mut ch.stream, ch.limits)
                        .await
                        .unwrap()
                        .unwrap();
                    let ready: Value = serde_json::from_slice(&ready_bytes).unwrap();
                    assert_eq!(ready["event"], "ready");
                    assert!(
                        ready["negotiatedCapabilities"]
                            .as_array()
                            .unwrap()
                            .contains(&json!("domainsV1"))
                    );
                    ch
                }
            };

            let mut remote = connect_remote(fixture.host.clone(), crate::server::gateway_owner::TransportKind::Direct).await;
            let remote_rpc = async |ch: &mut remote_wire::AuthenticatedChannel<
                tokio_util::compat::Compat<tokio::io::DuplexStream>,
            >,
                                    req: Value|
                   -> Value {
                remote_wire::write_json(
                    &mut ch.stream,
                    &serde_json::to_vec(&req).unwrap(),
                    ch.limits,
                )
                .await
                .unwrap();
                let bytes = tokio::time::timeout(
                    Duration::from_secs(3),
                    remote_wire::read_json(&mut ch.stream, ch.limits),
                )
                .await
                .unwrap()
                .unwrap()
                .unwrap();
                serde_json::from_slice(&bytes).unwrap()
            };

            // 1. Alias resolution happy-path write -> receipt -> reread on `alias-a` (`canonical-proj-a`).
            let remote_cmd = uuid::Uuid::new_v4().to_string();
            let set_ok = remote_rpc(
                &mut remote,
                json!({
                    "id": "r-set-1",
                    "method": "domain._ping.set",
                    "params": { "key": "mobile", "value": "synced" },
                    "context": { "projectId": alias_a, "serviceGeneration": "svc-a1" },
                    "commandId": remote_cmd
                }),
            )
            .await;
            assert_eq!(set_ok["result"]["value"], "synced", "{set_ok}");

            for method in ["interrupt", "answer", "pauseTask", "review", "manage", "nativeOwnerOnly"] {
                let denied = remote_rpc(&mut remote,json!({"id":method,"method":format!("domain._ping.{method}"),"params":{"message":"probe"},"context":{"projectId":alias_a}})).await;
                assert_eq!(denied["error"]["code"],"FORBIDDEN","{method}: {denied}");
            }

            // Stale `serviceGeneration` rejected with `RESYNC_REQUIRED`.
            let stale_gen = remote_rpc(
                &mut remote,
                json!({
                    "id": "r-stale",
                    "method": "domain._ping.get",
                    "params": { "key": "mobile" },
                    "context": { "projectId": alias_a, "serviceGeneration": "svc-wrong" }
                }),
            )
            .await;
            assert_eq!(stale_gen["error"]["code"], "RESYNC_REQUIRED");

            // Project-B (`alias-b`) denied (`FORBIDDEN`) because grant only covers `alias-a`!
            let proj_b_denied = remote_rpc(
                &mut remote,
                json!({
                    "id": "r-proj-b",
                    "method": "domain._ping.get",
                    "params": { "key": "mobile" },
                    "context": { "projectId": alias_b }
                }),
            )
            .await;
            assert_eq!(proj_b_denied["error"]["code"], "FORBIDDEN");

            // 2. Post-`await` live recheck: revoke grant mid-`await` during a query and prove response is blocked!
            let host_for_hook = fixture.host.clone();
            let revoke = set_remote_grant.clone();
            let set_revoked = move || revoke(&host_for_hook, 2, vec!["observe"]);
            *fixture.host.gateway.domains.after_await_hook.borrow_mut() =
                Some(Box::new(set_revoked));
            let mid_revoked = remote_rpc(
                &mut remote,
                json!({
                    "id": "r-mid-await",
                    "method": "domain._ping.get",
                    "params": { "key": "mobile" },
                    "context": { "projectId": alias_a }
                }),
            )
            .await;
            assert_eq!(mid_revoked["error"]["code"], "GRANT_CHANGED");

            drop(remote);
            // 3. Reconnect with downgraded `["observe"]` ONLY (no `"submit"`!) after grant change:
            //    - `domain._ping.get` (`Observe`) succeeds!
            //    - `domain._ping.set` (`Submit`) fails with `FORBIDDEN`!
            //    - `domain.receipt` on `remote_cmd` (which originally required `Submit`) reauthorizes `Submit`
            //      under current live auth and rejects with `FORBIDDEN` (`B2`)!
            set_remote_grant(&fixture.host, 3, vec!["observe"]);
            let prior_generation = fixture.host.identity.generation.clone();
            fixture.tasks.abort_all();
            drop(fixture);
            let fixture = Fixture::start_in(root.clone()).await;
            assert_ne!(fixture.host.identity.generation, prior_generation);
            register_fixture_project(&fixture.host, "canonical-proj-a", Some("svc-a1"));
            register_fixture_project(&fixture.host, "canonical-proj-b", Some("svc-b1"));
            *fixture.host.gateway.generation.borrow_mut() = "gw-gen-1".into();
            let mut observe_only =
                connect_remote(fixture.host.clone(), crate::server::gateway_owner::TransportKind::Direct).await;
            let get_ok = remote_rpc(
                &mut observe_only,
                json!({
                    "id": "obs-get",
                    "method": "domain._ping.get",
                    "params": { "key": "mobile" },
                    "context": { "projectId": alias_a }
                }),
            )
            .await;
            assert_eq!(get_ok["result"]["value"], "synced");

            let set_denied = remote_rpc(
                &mut observe_only,
                json!({
                    "id": "obs-set",
                    "method": "domain._ping.set",
                    "params": { "key": "mobile", "value": "illegal" },
                    "context": { "projectId": alias_a },
                    "commandId": uuid::Uuid::new_v4()
                }),
            )
            .await;
            assert_eq!(set_denied["error"]["code"], "FORBIDDEN");

            let receipt_denied = remote_rpc(
                &mut observe_only,
                json!({
                    "id": "obs-receipt",
                    "method": "domain.receipt",
                    "params": { "commandId": remote_cmd },
                    "context": { "projectId": alias_a }
                }),
            )
            .await;
            assert_eq!(receipt_denied["error"]["code"], "FORBIDDEN");

            drop(observe_only);
            let mut relay_reader = connect_remote(fixture.host.clone(), crate::server::gateway_owner::TransportKind::Relay).await;
            let schedule_list=json!({"id":"rs","method":"domain.schedules.list","params":{},"context":{"projectId":alias_a}});
            let mark=json!({"id":"mark","method":"domain.schedules.markRead","commandId":uuid::Uuid::new_v4(),"context":{"projectId":alias_a},"params":{"taskId":"relay-task","upToProgressSeq":3}});
            let db=fixture.host.schedules.store().unwrap();
            let reg=crate::schedule_store::domain::ScheduleBackend::binding(fixture.host.as_ref(),&db.borrow().db,"canonical-proj-a","relay-task",None).unwrap();
            let scope=crate::schedule_store::Scope{principal:"desktop-owner",source:"local",project:"canonical-proj-a",registration:&reg,source_thread:None};
            let plan=serde_json::from_value(json!({"version":1,"rule":{"kind":"interval","intervalSeconds":3600,"anchorAt":10000},"misfire":{"kind":"coalesce"},"overlap":"skip"})).unwrap();
            db.borrow_mut().write(&scope,"relay-task","seed",0,crate::schedule_store::Change::Create{title:"read",objective:"read",schedule:&plan,model:None,thread:None},1000).unwrap();
            db.borrow_mut().db.execute("UPDATE scheduled_tasks SET progress_seq=3",[]).unwrap();
            let observed=remote_rpc(&mut relay_reader,schedule_list.clone()).await;
            assert_eq!(observed["result"]["tasks"][0]["projectId"],alias_a,"{observed}");
            assert_eq!(remote_rpc(&mut relay_reader,mark.clone()).await["error"]["code"],"FORBIDDEN");
            assert_eq!(remote_rpc(&mut relay_reader,json!({"id":"host","method":"domain.schedules.hostOverview","params":{}})).await["error"]["code"],"FORBIDDEN");
            let bookmark = json!({"id":"pin","method":"domain.bookmarks.upsert","context":{"projectId":alias_a},
                "commandId":uuid::Uuid::new_v4(),"params":{"bookmarkId":"mobile","filePath":"README.md","label":"Read","note":""}});
            let list = |alias: &str| json!({"id":"list","method":"domain.bookmarks.list","params":{},"context":{"projectId":alias}});
            assert_eq!(remote_rpc(&mut relay_reader, list(&alias_a)).await["result"]["revision"], 0);
            assert_eq!(remote_rpc(&mut relay_reader, list(&alias_b)).await["error"]["code"], "FORBIDDEN");
            assert_eq!(remote_rpc(&mut relay_reader, bookmark.clone()).await["error"]["code"], "FORBIDDEN");
            drop(relay_reader);
            // Re-grant `["observe", "submit"]` at revision 4 -> `domain.receipt` now succeeds!
            set_remote_grant(&fixture.host, 4, vec!["observe", "submit"]);
            let (headroom, set_queued_bytes) =
                crate::gateway::relay::RelayHeadroom::test_fixture(0);
            let mut restored = {
                let snap = fixture.host.remote.snapshot(&fixture.host.registry).unwrap();
                let kind = crate::server::gateway_owner::TransportKind::Relay;
                let transport = crate::server::gateway_owner::transport_key(&snap["config"], kind);
                let admission = crate::server::gateway_owner::Admission {
                    generation: "gw-gen-1".into(),
                    kind,
                    transport,
                    close: Rc::new(|| {}),
                };
                let (server, client) = tokio::io::duplex(65536);
                tokio::task::spawn_local(
                    crate::server::gateway_owner::session::Session::run_with_headroom(
                        fixture.host.clone(),
                        server.compat(),
                        host_identity.clone(),
                        admission,
                        Some(headroom),
                    ),
                );
                let mut ch = remote_wire::authenticate(
                    client.compat(),
                    &peer_identity,
                    Some(host_identity.peer()),
                    remote_wire::WireLimits::default(),
                )
                .await
                .unwrap();
                let hello = json!({
                    "method": "hello",
                    "apiVersion": "areal.remote.v2",
                    "clientVersion": "1.0",
                    "displayName": "iOS NSH",
                    "clientKind": "ios",
                    "capabilities": ["domainsV1"],
                });
                remote_wire::write_json(
                    &mut ch.stream,
                    &serde_json::to_vec(&hello).unwrap(),
                    ch.limits,
                )
                .await
                .unwrap();
                ch.limits = remote_wire::WireLimits::authenticated();
                let ready_bytes = remote_wire::read_json(&mut ch.stream, ch.limits)
                    .await
                    .unwrap()
                    .unwrap();
                let ready: Value = serde_json::from_slice(&ready_bytes).unwrap();
                assert_eq!(ready["event"], "ready");
                ch
            };
            let marked=remote_rpc(&mut restored,mark).await;
            assert_eq!(marked["result"]["readProgressSeq"],3,"{marked}");
            assert_eq!(remote_rpc(&mut restored,json!({"id":"write","method":"domain.schedules.control","context":{"projectId":alias_a},"params":{"taskId":"relay-task","expectedRevision":1,"action":"pause"},"commandId":uuid::Uuid::new_v4()})).await["error"]["code"],"FORBIDDEN");
            db.borrow_mut().db.execute("UPDATE scheduled_tasks SET health_state='orphan' WHERE task_id='relay-task'",[]).unwrap();
            for (method,params) in [
                ("globalGet",json!({"taskId":"relay-task"})),
                ("globalRuns",json!({"taskId":"relay-task"})),
                ("globalMarkRead",json!({"taskId":"relay-task","upToProgressSeq":3})),
                ("globalControl",json!({"taskId":"relay-task","expectedRevision":1,"action":"delete"})),
            ] {
                let mut req=json!({"id":"owner","method":format!("domain.schedules.{method}"),"params":params});
                if matches!(method,"globalMarkRead" | "globalControl") {
                    req["commandId"]=json!(uuid::Uuid::new_v4());
                }
                let denied=remote_rpc(&mut restored,req).await;
                assert_eq!(denied["error"]["code"],"FORBIDDEN","{denied}");
            }
            let pinned = remote_rpc(&mut restored, bookmark).await;
            assert_eq!(pinned["result"]["revision"], 1, "{pinned}");
            let listed = remote_rpc(&mut restored, list(&alias_a)).await;
            assert_eq!(listed["result"]["bookmarks"][0]["filePath"], "README.md");
            let receipt_ok = remote_rpc(
                &mut restored,
                json!({
                    "id": "restored-receipt",
                    "method": "domain.receipt",
                    "params": { "commandId": remote_cmd },
                    "context": { "projectId": alias_a }
                }),
            )
            .await;
            assert_eq!(receipt_ok["result"]["admissionState"], "accepted");
            assert_eq!(receipt_ok["result"]["result"]["value"], "synced");

            // 4. Relay outbound headroom (`D2`): open watch on `restored`, then pin queued Relay bytes
            //    to 800 KiB (< 1 MiB `SEND_BYTES` cliff, within the 256 KiB reserved headroom).
            //    Two watch updates (`v1`, `v2`) coalesce in-memory without emitting over Relay until drained!
            let watch_open = remote_rpc(
                &mut restored,
                json!({
                    "id": "r-watch-1",
                    "method": "domain._ping.watch",
                    "params": { "key": "mobile" },
                    "context": { "projectId": alias_a }
                }),
            )
            .await;
            let r_sub = watch_open["result"]["subscriptionId"]
                .as_str()
                .unwrap()
                .to_owned();
            assert_eq!(watch_open["result"]["snapshot"]["value"], "synced");

            set_queued_bytes(800 * 1024);
            for next_val in ["coalesce-1", "coalesce-2"] {
                let updated = remote_rpc(
                    &mut restored,
                    json!({
                        "id": format!("r-upd-{next_val}"),
                        "method": "domain._ping.set",
                        "params": { "key": "mobile", "value": next_val },
                        "context": { "projectId": alias_a },
                        "commandId": uuid::Uuid::new_v4()
                    }),
                )
                .await;
                assert_eq!(updated["result"]["value"],next_val,"{updated}");
            }
            // While queued bytes sit at 800 KiB, NO watch delta crosses the Relay channel!
            let withheld = tokio::time::timeout(
                Duration::from_millis(75),
                remote_wire::read_json(&mut restored.stream, restored.limits),
            )
            .await;
            assert!(
                withheld.is_err(),
                "expected watch delta withheld while Relay outbound queue is within 256 KiB of 1 MiB"
            );

            // Drain Relay outbound buffer below headroom -> single latest coalesced state (`coalesce-2`) arrives!
            set_queued_bytes(0);
            let drained_bytes = tokio::time::timeout(
                Duration::from_secs(3),
                remote_wire::read_json(&mut restored.stream, restored.limits),
            )
            .await
            .unwrap()
            .unwrap()
            .unwrap();
            let drained_ev: Value = serde_json::from_slice(&drained_bytes).unwrap();
            assert_eq!(drained_ev["event"], "domain.event");
            assert_eq!(drained_ev["subscriptionId"], r_sub);
            assert_eq!(drained_ev["payload"]["value"], "coalesce-2");
        })
        .await;
}

#[test]
fn c1_persisted_v17_session_json_schema_stays_unchanged_alongside_domain_sqlite_tables() {
    assert_eq!(areal_engine::state_version(), 17);
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap().join("home");
    storage::private_dir(&home).unwrap();
    let store_dir = home.join("projects/p1/state");
    storage::private_dir(&store_dir).unwrap();

    // Persist a genuine v17 session JSON file on disk and record its raw JSON keys & version.
    let thread_id = uuid::Uuid::new_v4().to_string();
    let session_path = store_dir.join(format!("{thread_id}.json"));
    let v17_json = json!({
        "version": 17,
        "thread": {
            "id": thread_id,
            "preview": "legacy v17 thread",
            "createdAt": 1700000000,
            "updatedAt": 1700000000,
            "cwd": temp.path(),
            "modelProvider": "fixture",
            "sessionId":thread_id,"parentThreadId":null,"cliVersion":"fixture","source":"cli","ephemeral":false,
            "status": { "type": "idle" },
            "turns": []
        }
    });
    storage::write(&session_path, &v17_json).unwrap();

    // Execute additive domain SQLite mutations in `host/domains.db`.
    let domain_store = crate::domain_store::DomainStore::open(&home).unwrap();
    assert_eq!(domain_store.ping_set("p1", "featureFlag", "on").unwrap(), 1);
    assert_eq!(
        domain_store.ping_get("p1", "featureFlag").unwrap(),
        (Some("on".into()), 1)
    );

    // Reread through the same persisted conversation reader used by Host history.
    assert_eq!(storage::read::<Value>(&session_path).unwrap(), v17_json);
    let loaded = areal_engine::PersistedConversation::read(
        &store_dir,
        &temp.path().canonicalize().unwrap(),
        &thread_id,
    )
    .unwrap();
    assert_eq!(loaded.thread().preview, "legacy v17 thread");

    let mut edited = v17_json;
    edited["thread"]["preview"] = json!("legacy edited title");
    storage::write(&session_path, &edited).unwrap();
    let reloaded = areal_engine::PersistedConversation::read(
        &store_dir,
        &temp.path().canonicalize().unwrap(),
        &thread_id,
    )
    .unwrap();
    assert_eq!(reloaded.thread().preview, "legacy edited title");
    let raw_on_disk: Value = storage::read(&session_path).unwrap();
    assert_eq!(raw_on_disk["version"], 17);
}

#[tokio::test(flavor = "current_thread")]
async fn bookmarks_loopback_watch_read_only_and_reconnect_receipt() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        register_fixture_project(&fixture.host, "a", Some("svc-a"));
        register_fixture_project(&fixture.host, "b", None);
        let client = fixture.client().await;
        let open = async |writable: bool| {
            let ticket = client.web_ticket(NSH_ORIGIN).await.unwrap();
            let mut socket = connect(&ticket, NSH_ORIGIN).await;
            let mut request = hello(&ticket);
            request["params"]["capabilities"] = if writable {
                json!(["gui-read-v1", "gui-write-v1", "domainsV1"])
            } else {
                json!(["gui-read-v1", "domainsV1"])
            };
            write(&mut socket, request).await;
            assert!(read(&mut socket).await["result"].is_object());
            socket
        };
        let rpc = async |socket: &mut ClientSocket, req: Value| {
            write(socket, req).await;
            read(socket).await
        };
        let mut reader = open(false).await;
        let mut writer = open(true).await;
        let command = uuid::Uuid::new_v4();
        let ctx = json!({"projectId":"a"});
        let mut save = json!({"version":1,"id":"save","method":"domain.bookmarks.upsert","context":ctx,
            "commandId":command,"params":{"bookmarkId":"b-1","filePath":"src/lib.rs","lineNumber":42,"label":"入口","note":"inspect"}});
        let denied = rpc(&mut reader, save.clone()).await;
        assert_eq!(denied["error"]["reason"], "readOnly", "{denied}");
        let watch = rpc(&mut reader, json!({"version":1,"id":"watch","method":"domain.bookmarks.watch","context":ctx,"params":{}})).await;
        assert_eq!(watch["result"]["snapshot"], json!({"bookmarks":[],"revision":0}), "{watch}");
        let saved = rpc(&mut writer, save.clone()).await;
        assert_eq!(saved["result"]["revision"], 1, "{saved}");
        let event = read(&mut reader).await;
        assert_eq!(event["method"], "domain.event");
        assert_eq!(event["params"]["replaceable"], true);
        assert_eq!(event["params"]["payload"]["bookmarks"][0]["lineNumber"], 42);
        assert_eq!(rpc(&mut writer, save.clone()).await["error"]["reason"], "rejectKnown");
        save["params"]["note"] = json!("different");
        assert_eq!(rpc(&mut writer, save).await["error"]["code"], "CONFLICT");
        drop(writer);
        let mut writer = open(true).await;
        let receipt = rpc(&mut writer, json!({"version":1,"id":"receipt","method":"domain.receipt","context":ctx,"params":{"commandId":command}})).await;
        assert_eq!(receipt["result"]["admissionState"], "accepted", "{receipt}");
        assert_eq!(receipt["result"]["target"], "bookmark:b-1");
        assert_eq!(receipt["result"]["result"], saved["result"]);
        assert_eq!(receipt["result"]["payloadSha256"].as_str().unwrap().len(), 64);
        let list = |project: &str| json!({"version":1,"id":"list","method":"domain.bookmarks.list","context":{"projectId":project},"params":{}});
        assert_eq!(rpc(&mut writer, list("b")).await["result"]["revision"], 0);
        assert_eq!(rpc(&mut writer, list("a")).await["result"], event["params"]["payload"]);
        for _ in 0..2 {
            let removed = rpc(&mut writer, json!({"version":1,"id":"remove","method":"domain.bookmarks.remove","context":ctx,
                "commandId":uuid::Uuid::new_v4(),"params":{"bookmarkId":"b-1"}})).await;
            assert_eq!(removed["result"]["revision"], 2, "{removed}");
        }
        assert_eq!(read(&mut reader).await["params"]["payload"], json!({"bookmarks":[],"revision":2}));
        let reopened = crate::domain_store::DomainStore::open(&fixture.host.home).unwrap();
        assert_eq!(reopened.bookmarks("a").unwrap().revision, 2);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn domains_schedules_native_scope_replay_postbacks_and_reopen() {
    tokio::task::LocalSet::new().run_until(async {
    let fixture=Fixture::start().await;
    let host=&fixture.host;
    register_fixture_project(host,"a",None);
    register_fixture_project(host,"b",None);
    let (mut parent,nonce)=v2_parent(host).await;
    let ticket=v2_call(&mut parent,host,"web.ticket",json!({"origin":NSH_ORIGIN,"ownerNonce":nonce})).await;
    let ticket:LocalWebTicketResult=serde_json::from_value(ticket["result"].clone()).unwrap();
    let mut socket=connect(&ticket,NSH_ORIGIN).await;
    let mut handshake=hello(&ticket);
    handshake["params"]["capabilities"]=json!(["gui-read-v1","gui-write-v1","domainsV1"]);
    write(&mut socket,handshake).await;
    assert!(read(&mut socket).await["result"].is_object());
    let rpc=async |socket:&mut ClientSocket,req:Value|{write(socket,req).await;read(socket).await};
    let ctx=json!({"projectId":"a"});
    let create=json!({"version":1,"id":"c","method":"domain.schedules.create","context":ctx,"commandId":uuid::Uuid::new_v4(),"params":{"title":"Track","objective":"Observe","workspacePreference":"worktree","workspaceBaseRef":"main","schedule":{"version":1,"rule":{"kind":"cron","expr":"0 10 * * *","timeZone":"UTC","activeWindow":{"timeZone":"UTC","startLocalTime":"09:00","endLocalTime":"11:00"}},"misfire":{"kind":"coalesce"},"overlap":"skip"}}});
    let reply=rpc(&mut socket,create.clone()).await;
    assert_eq!(reply["result"]["revision"],1,"{reply}");
    let duplicate=rpc(&mut socket,create.clone()).await;
    assert_eq!(duplicate["error"]["reason"],"rejectKnown","{duplicate}");
    let receipt=rpc(&mut socket,json!({"version":1,"id":"receipt","method":"domain.receipt","context":ctx,"params":{"commandId":create["commandId"]}})).await;
    assert_eq!(receipt["result"]["result"],reply["result"],"{receipt}");
    let id=reply["result"]["taskId"].as_str().unwrap();
    let get=|name:&str|json!({"version":1,"id":"q","method":format!("domain.schedules.{name}"),"params":{}});
    let mut global=create;
    global.as_object_mut().unwrap().remove("context");
    global["method"]=json!("domain.schedules.globalCreate");
    let g=rpc(&mut socket,global).await;
    assert_eq!(g["result"]["revision"],1,"{g}");
    assert_eq!(rpc(&mut socket,get("globalList")).await["result"]["tasks"].as_array().unwrap().len(),1);
    let overview=rpc(&mut socket,get("hostOverview")).await;
    assert_eq!(overview["result"]["tasks"].as_array().unwrap().len(),2);
    let mut wrong=get("globalGet");
    wrong["params"]=json!({"taskId":id});
    assert_eq!(rpc(&mut socket,wrong).await["error"]["code"],"FORBIDDEN");
    let mut detail=get("get");
    detail["context"]=json!({"projectId":"b"});
    detail["params"]=json!({"taskId":id});
    assert_eq!(rpc(&mut socket,detail.clone()).await["error"]["code"],"FORBIDDEN");
    detail["context"]=ctx.clone();
    let t=rpc(&mut socket,detail).await;
    assert_eq!(t["result"]["task"]["workspaceBaseRef"],"main","{t}");
    {
        let db=&host.schedules.store().unwrap().borrow().db;
        db.execute("UPDATE scheduled_tasks SET completion_state='completed',paused=1,progress_seq=1 WHERE task_id=?",[id]).unwrap();
        db.execute("INSERT INTO schedule_postbacks(postback_id,logical_project_id,registration_id,target_thread_id,task_id,run_id,progress_seq,task_title_snapshot,outcome_kind,summary_text,created_at_ms) SELECT 'p','a',execution_registration_id,'thread',task_id,'r',1,title,'completed','Found',123 FROM scheduled_tasks WHERE task_id=?",[id]).unwrap();
    }
    let mut posts=get("threadPostbacks");
    posts["params"]=json!({"threadId":"thread"});
    posts["context"]=ctx.clone();
    assert_eq!(rpc(&mut socket,posts.clone()).await["result"]["postbacks"][0]["summaryText"],"Found");
    posts["context"]=json!({"projectId":"b"});
    assert_eq!(rpc(&mut socket,posts).await["result"]["postbacks"],json!([]));
    let control=|action:&str|json!({"version":1,"id":"control","method":"domain.schedules.control","context":ctx,"commandId":uuid::Uuid::new_v4(),"params":{"taskId":id,"action":action,"expectedRevision":1}});
    assert_eq!(rpc(&mut socket,control("resume")).await["result"]["error"],"completed");
    assert_eq!(rpc(&mut socket,control("reopen")).await["result"]["revision"],2);
}).await;
}

#[tokio::test(flavor = "current_thread")]
async fn domains_schedules_standalone_latest_finding_global_mark_read_and_orphan_controls() {
    use crate::schedule_store::domain::ScheduleBackend;
    use crate::schedule_store::{Change, Observation, Scope};
    use areal_protocol::goals::GoalUsage;
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_fixture_project(host, "a", None);
        let (mut parent, nonce) = v2_parent(host).await;
        let ticket = v2_call(&mut parent,host,"web.ticket",json!({"origin":NSH_ORIGIN,"ownerNonce":nonce})).await;
        let ticket: LocalWebTicketResult = serde_json::from_value(ticket["result"].clone()).unwrap();
        let mut socket = connect(&ticket, NSH_ORIGIN).await;
        let mut handshake = hello(&ticket);
        handshake["params"]["capabilities"] = json!(["gui-read-v1","gui-write-v1","domainsV1"]);
        write(&mut socket,handshake).await;
        assert!(read(&mut socket).await["result"].is_object());
        let rpc = async |socket: &mut ClientSocket, req: Value| {
            write(socket,req).await;
            read(socket).await
        };
        let request = |name: &str, params: Value| {
            let mut req = json!({"version":1,"id":"q","method":format!("domain.schedules.{name}"),"params":params});
            if name.ends_with("Control") || name.ends_with("MarkRead") || name == "control" || name == "markRead" {
                req["commandId"] = json!(uuid::Uuid::new_v4());
            }
            req
        };
        let seed = |project: &str| {
            let id = uuid::Uuid::new_v4().to_string();
            let mut store = host.schedules.store().unwrap().borrow_mut();
            let registration = host.binding(&store.db,project,&id,None).unwrap();
            let scope = Scope {principal:"desktop-owner",source:"local",project,registration:&registration,source_thread:None};
            let plan = serde_json::from_value(json!({"version":1,"rule":{"kind":"interval","intervalSeconds":3600,"anchorAt":10000},"misfire":{"kind":"coalesce"},"overlap":"skip"})).unwrap();
            store.write(&scope,&id,&id,0,Change::Create{title:"Standalone",objective:"Monitor",schedule:&plan,model:None,thread:None},1000).unwrap();
            let start = |store: &mut crate::schedule_store::ScheduleStore, revision| {
                let reply = store.write(&scope,&id,&uuid::Uuid::new_v4().to_string(),revision,Change::RunNow,2000).unwrap();
                store.dispatch(reply["runId"].as_str().unwrap(),2001).unwrap().unwrap()
            };
            let attempt = start(&mut store,1);
            store.attach_session(&attempt,&json!({"threadId":"check","report":{"outcome":"progress","summary":"Standalone finding","next_state":1}})).unwrap();
            store.observe(&attempt,Observation::Completed(&GoalUsage::default()),2002).unwrap();
            let active = (!project.is_empty()).then(|| start(&mut store,2).run);
            (id, active)
        };
        let (global, _) = seed("");
        let (id, active) = seed("a");
        let overview = rpc(&mut socket, request("hostOverview",json!({}))).await;
        let tasks = overview["result"]["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(),2);
        for task in tasks {
            assert_eq!(task["latestFinding"],"Standalone finding");
            assert_eq!(task["progressSeq"],1);
            assert_eq!(task["readProgressSeq"],0);
        }
        let mark = |id: &str| request("globalMarkRead",json!({"taskId":id,"upToProgressSeq":1}));
        let control = |action: &str, rev: i64| request("globalControl",json!({"taskId":id,"expectedRevision":rev,"action":action}));
        assert_eq!(rpc(&mut socket,mark(&global)).await["result"]["readProgressSeq"],1);
        assert_eq!(rpc(&mut socket,request("globalGet",json!({"taskId":global}))).await["result"]["task"]["readProgressSeq"],1);
        assert_eq!(rpc(&mut socket,mark(&id)).await["error"]["code"],"FORBIDDEN");
        assert_eq!(rpc(&mut socket,control("pause",3)).await["error"]["code"],"FORBIDDEN");

        host.slots.borrow_mut().remove("a");
        let detail = || request("globalGet",json!({"taskId":id}));
        let orphan = rpc(&mut socket,detail()).await;
        assert_eq!(orphan["result"]["task"]["healthState"],"orphan","{orphan}");
        assert_eq!(orphan["result"]["task"]["latestFinding"],"Standalone finding");
        assert_eq!(rpc(&mut socket,request("globalRuns",json!({"taskId":id}))).await["result"]["runs"][0]["runId"],json!(active));
        register_fixture_project(host, "a", None);
        host.slots.borrow_mut().get_mut("a").unwrap().registration.data_dir = host.home.join("other-state");
        for (method, params) in [
            ("get",json!({"taskId":id})), ("runs",json!({"taskId":id})),
            ("control",json!({"taskId":id,"expectedRevision":3,"action":"pause"})),
            ("markRead",json!({"taskId":id,"upToProgressSeq":1})),
        ] {
            let mut req = request(method,params);
            req["context"] = json!({"projectId":"a"});
            let reply = rpc(&mut socket,req).await;
            assert_eq!(reply["error"]["code"],"FORBIDDEN","{reply}");
        }
        for action in ["resume","runNow","reopen"] {
            assert_eq!(rpc(&mut socket,control(action,3)).await["error"]["code"],"FORBIDDEN");
        }
        assert_eq!(rpc(&mut socket,mark(&id)).await["result"]["readProgressSeq"],1);
        assert_eq!(rpc(&mut socket,control("pause",3)).await["result"]["revision"],4);
        let mut stop = control("stopRun",4);
        stop["params"]["expectedRunId"] = json!(active);
        assert_eq!(rpc(&mut socket,stop).await["result"]["revision"],5);
        assert_eq!(rpc(&mut socket,detail()).await["result"]["task"]["runs"][0]["cancelRequested"],true);
        assert_eq!(rpc(&mut socket,control("delete",5)).await["result"]["revision"],6);
        assert_eq!(rpc(&mut socket,detail()).await["result"]["task"]["deleteRequested"],true);
    }).await;
}
