use super::*;
use tokio::net::TcpListener;
use tokio::task::LocalSet;

struct Call {
    request: Value,
    answers: mpsc::UnboundedSender<Value>,
}
impl Call {
    fn reply(self, result: Value) {
        self.answers
            .send(json!({"id":self.request["id"],"result":result}))
            .unwrap();
    }
    fn unknown(self) {
        self.answers.send(json!({"id":self.request["id"],"error":{"code":-32010,"message":"unknown","data":{"reason":"MODEL_CONFIGURATION_UNKNOWN"}}})).unwrap();
    }
}
struct Fixture {
    _root: tempfile::TempDir,
    host: Rc<Host>,
    session: Rc<CoreSession>,
    calls: mpsc::UnboundedReceiver<Call>,
    server: AbortHandle,
    runner: AbortHandle,
    path: PathBuf,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.runner.abort();
        self.session.close();
        self.server.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().canonicalize().unwrap();
        let mut base = crate::server::schedules::tests::fixture(&directory);
        Rc::get_mut(&mut base.registry).unwrap().vault =
            crate::vault::Vault::isolated_files(&base.home);
        let source = crate::workbench_owner::Source {
            profile: directory.join("profile"),
            core_home: directory.join("data"),
            legacy_service_home: directory.join("legacy"),
        };
        storage::private_dir(&source.profile).unwrap();
        storage::private_dir(&source.core_home).unwrap();

        base.registry.register_fixture(&source);
        base.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .source = crate::ProjectSource::Gui {
            profile: source.profile,
            legacy_project_id: "logical".into(),
        };
        let path = directory.join(".areal/config.toml");
        storage::private_dir(path.parent().unwrap()).unwrap();
        std::fs::write(&path,"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture'}]\n").unwrap();
        Self::connected(root, base, path, true).await
    }

    async fn connected(
        root: tempfile::TempDir,
        base: Host,
        path: PathBuf,
        require_source: bool,
    ) -> Self {
        let registration = base.slots.borrow()["project"].registration.clone();
        let launch = LaunchInputs {
            workspace: registration.workspace.clone(),
            cwd: registration.workspace.clone(),
            config_home: path.parent().unwrap().to_owned(),
            homedir: Some(root.path().canonicalize().unwrap()),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: Default::default(),
            credential_names: vec![],
            options: Default::default(),
        };
        let launch_path = base
            .home
            .join("host/launch")
            .join(storage::digest(b"project"))
            .join("inputs.json");
        storage::private_dir(launch_path.parent().unwrap()).unwrap();
        storage::write(&launch_path, &launch).unwrap();
        let host = Rc::new(base);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = Service {
            identity: areal_protocol::service::Identity {
                protocol_version: 1,
                service_id: "service".into(),
                generation: "generation".into(),
                workspace: registration.workspace,
                data_dir: registration.data_dir,
                config_fingerprint: "fixture".into(),
            },
            owner: Some(host.owner()),
            endpoint: format!("ws://{}/", listener.local_addr().unwrap()),
            web_url: String::new(),
            auth_file: host.home.join("auth-core.json"),
            log_file: host.home.join("core.log"),
            host_pid: 1,
            core_pid: 2,
            state: areal_protocol::service::State::Ready,
        };
        storage::write(
            &service.auth_file,
            &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]}),
        )
        .unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.state = "ready".into();
            slot.service = Some(service.clone());
            let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
            slot.writer = Some(writer);
            slot.lifetime = Some(Rc::new(lifetime));
        }
        let (sender, calls) = mpsc::unbounded_channel();
        let server = tokio::task::spawn_local(async move {
            let (stream,_) = listener.accept().await.unwrap();
            let socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut writer,mut reader) = socket.split();
            let (answers,mut replies) = mpsc::unbounded_channel::<Value>();
            loop {
                tokio::select! {
                    Some(value) = replies.recv() => {if writer.send(Message::Text(value.to_string().into())).await.is_err(){break;}},
                    message = reader.next() => {
                        let Some(Ok(Message::Text(text))) = message else {break;};
                        let request:Value=serde_json::from_str(&text).unwrap();
                        if request["method"] == "initialize" {
                            writer.send(Message::Text(json!({"id":request["id"],"result":{}}).to_string().into())).await.unwrap();
                        } else if request.get("id").is_some()
                            && sender.send(Call{request,answers:answers.clone()}).is_err() { break; }
                    }
                }
            }
        }).abort_handle();
        let session = connect(host.clone(), "project", service).await.unwrap();
        session.ready.set(true);
        host.schedules
            .connections
            .sessions
            .borrow_mut()
            .insert("project".into(), session.clone());
        assert!(
            session.current(&host),
            "fixture must install a current execution connection"
        );
        // 异步读取会让出执行权。先验证夹具，再启动观察者，让调用者同步写完初始配置。
        if require_source {
            assert!(
                desired(&host, &session).await.unwrap().is_some(),
                "fixture must have a committed credential source"
            );
        }
        let runner = tokio::task::spawn_local(run(host.clone(), session.clone())).abort_handle();
        Self {
            _root: root,
            host,
            session,
            calls,
            server,
            runner,
            path,
        }
    }
    async fn call(&mut self, method: &str) -> Call {
        let call = tokio::time::timeout(Duration::from_secs(5), self.calls.recv())
            .await
            .unwrap_or_else(|error| {
                panic!(
                    "Core did not receive {method}: {error}; application={}",
                    self.session.model_application.read()
                )
            })
            .unwrap();
        assert_eq!(call.request["method"], method);
        call
    }
    fn proof(&self, revision: &str, sequence: u64) -> Value {
        json!({"serviceId":"service","generation":"generation","applied":{"revision":revision,"sequence":sequence},"credentialStates":{},"modelRevision":"model"})
    }
    fn change(&self, name: &str) -> String {
        let launch = inputs(&self.host, "project").unwrap();
        let inputs = crate::launch::config_inputs(&self.host.home, &launch, &BTreeMap::new());
        let mut current = areal_config::models::read(&inputs, &[]).unwrap();
        current.data[0].name = name.into();
        let result = areal_config::models::write(
            &inputs,
            areal_config::models::ModelConfigurationUpdate {
                expected_revision: current.revision,
                data: current.data,
                default_model: current.default_model,
            },
            &[],
        )
        .unwrap();
        self.host.changed();
        result.revision
    }
}

#[tokio::test(flavor = "current_thread")]
async fn unknown_original_apply_is_not_replayed_and_new_desired_configuration_can_advance() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let before = f.call("areal/server/modelConfiguration/read").await;
            let first = f.change("First desired");
            before.reply(f.proof("old", 0));
            // 第一轮捕获了旧文件版本，下一轮才允许对新意图准入。
            let next = f.call("areal/server/modelConfiguration/read").await;
            next.reply(f.proof("old", 0));
            f.call("areal/server/status")
                .await
                .reply(json!({"restartSafe":true}));
            let apply = f.call("areal/server/modelConfiguration/apply").await;
            assert_eq!(apply.request["params"]["targetRevision"], first);
            let original = apply.request["params"]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            apply.unknown();
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(read.request["params"]["requestId"], original);
            let mut unknown = f.proof("old", 0);
            unknown["operation"] = json!({"requestId":original,"state":"unknown"});
            read.reply(unknown.clone());
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(read.request["params"]["requestId"], original);
            read.reply(unknown.clone());
            f.call("areal/server/modelConfiguration/read")
                .await
                .reply(f.proof("old", 0));
            let second = f.change("Second desired");
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(read.request["params"]["requestId"], original);
            read.reply(unknown);
            f.call("areal/server/modelConfiguration/read")
                .await
                .reply(f.proof("old", 0));
            f.call("areal/server/status")
                .await
                .reply(json!({"restartSafe":true}));
            let apply = f.call("areal/server/modelConfiguration/apply").await;
            assert_eq!(apply.request["params"]["targetRevision"], second);
            let next = apply.request["params"]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            assert_ne!(next, original);
            apply.reply(f.proof(&second, 1));
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(read.request["params"]["requestId"], next);
            let mut applied = f.proof(&second, 1);
            applied["operation"] =
                json!({"requestId":next,"state":"applied","result":f.proof(&second,1)});
            let mut changes = f.host.changes.subscribe();
            read.reply(applied);
            tokio::time::timeout(Duration::from_secs(5), async {
                while f.session.model_application.read()["kind"] != "applied" {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let (_, journal) = f
                .host
                .journal
                .native_snapshot(&scope("project"))
                .await
                .unwrap();
            assert_eq!(journal["pending"].as_array().unwrap().len(), 1);
            assert_eq!(journal["pending"][0]["params"]["requestId"], original);
            assert!(journal["pending"][0]["params"].get("credentials").is_none());
            assert_eq!(
                journal["outcomes"][&next]["response"]["result"]["applied"]["revision"],
                second
            );
            assert!(
                std::fs::read_to_string(&f.path)
                    .unwrap()
                    .contains("Second desired")
            );
        })
        .await;
}

impl Fixture {
    async fn applied(&mut self, apply: Call, revision: &str, sequence: u64) -> String {
        let id = apply.request["params"]["requestId"]
            .as_str()
            .unwrap()
            .to_owned();
        apply.reply(self.proof(revision, sequence));
        let read = self.call("areal/server/modelConfiguration/read").await;
        assert_eq!(read.request["params"]["requestId"], id);
        let mut proof = self.proof(revision, sequence);
        proof["operation"] =
            json!({"requestId":id,"state":"applied","result":self.proof(revision,sequence)});
        let mut changes = self.host.changes.subscribe();
        read.reply(proof);
        tokio::time::timeout(Duration::from_secs(5), async {
            while self.session.model_application.read()["kind"] != "applied" {
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        id
    }
}

#[tokio::test(flavor = "current_thread")]
async fn busy_project_defers_without_admission_then_applies_when_idle() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let initial = f.call("areal/server/modelConfiguration/read").await;
            let revision = desired(&f.host, &f.session)
                .await
                .unwrap()
                .unwrap()
                .document
                .revision;
            initial.reply(f.proof("old", 0));
            f.call("areal/server/status")
                .await
                .reply(json!({"restartSafe":false}));
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(f.session.model_application.read()["kind"], "deferred");
            assert!(
                f.host
                    .journal
                    .native_snapshot(&scope("project"))
                    .await
                    .unwrap()
                    .1["pending"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
            read.reply(f.proof("old", 0));
            f.call("areal/server/status")
                .await
                .reply(json!({"restartSafe":true}));
            let apply = f.call("areal/server/modelConfiguration/apply").await;
            assert_eq!(apply.request["params"]["targetRevision"], revision);
            f.applied(apply, &revision, 1).await;
            assert!(
                f.host
                    .journal
                    .native_snapshot(&scope("project"))
                    .await
                    .unwrap()
                    .1["pending"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn known_rejection_waits_for_explicit_intent_before_new_application() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let revision = desired(&f.host,&f.session).await.unwrap().unwrap().document.revision;
        f.call("areal/server/modelConfiguration/read").await.reply(f.proof("old",0));
        f.call("areal/server/status").await.reply(json!({"restartSafe":true}));
        let apply = f.call("areal/server/modelConfiguration/apply").await;
        let original = apply.request["params"]["requestId"].as_str().unwrap().to_owned();
        apply.unknown();
        let read = f.call("areal/server/modelConfiguration/read").await;
        let mut rejected = f.proof("old",0);
        rejected["operation"] = json!({"requestId":original,"state":"rejected","error":{"code":-32010,"message":"rejected","data":{"reason":"INVALID_CONFIGURATION"}}});
        read.reply(rejected);
        let read = f.call("areal/server/modelConfiguration/read").await;
        assert_eq!(f.session.model_application.read()["kind"],"failed");
        // 第二轮仍只读；明确重试意图才允许新准入，配置文件不需要改写。
        let command = uuid::Uuid::new_v4().to_string();
        let source = desired(&f.host,&f.session).await.unwrap().unwrap().source;
        intent(&f.host,"project",&source,&command,&revision).await.unwrap();
        intent(&f.host,"project",&source,&command,&revision).await.unwrap();
        read.reply(f.proof("old",0));
        f.call("areal/server/modelConfiguration/read").await.reply(f.proof("old",0));
        f.call("areal/server/status").await.reply(json!({"restartSafe":true}));
        let apply = f.call("areal/server/modelConfiguration/apply").await;
        assert_ne!(apply.request["params"]["requestId"],original);
        let next = f.applied(apply,&revision,1).await;
        let journal = f.host.journal.native_snapshot(&scope("project")).await.unwrap().1;
        assert_eq!(journal["outcomes"][original]["response"]["error"]["data"]["reason"],"INVALID_CONFIGURATION");
        assert_eq!(journal["outcomes"][next]["response"]["result"]["applied"]["revision"],revision);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn replaced_generation_cannot_publish_late_configuration_proof() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let read = f.call("areal/server/modelConfiguration/read").await;
            let revision = desired(&f.host, &f.session)
                .await
                .unwrap()
                .unwrap()
                .document
                .revision;
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .identity
                .generation = "replacement".into();
            read.reply(f.proof(&revision, 1));
            tokio::task::yield_now().await;
            assert_ne!(f.session.model_application.read()["kind"], "applied");
            assert!(
                f.host
                    .journal
                    .native_snapshot(&scope("project"))
                    .await
                    .unwrap()
                    .1["pending"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn stored_credentials_only_enter_private_core_apply_and_never_application_journal() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let read = f.call("areal/server/modelConfiguration/read").await;
        let source = desired(&f.host,&f.session).await.unwrap().unwrap().source;
        let reference = "AREAL_CREDENTIAL_fixture";
        f.host.registry.vault.dispatch_async("vault.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),
            "expectedGeneration":f.host.identity.generation,"expectedRevision":0,
            "slot":{"kind":"providerCredential","sourceId":source,"reference":reference},"value":"synthetic-model-application-key"}),
            &f.host.identity.generation,&f.host.registry).await.unwrap();
        let launch = inputs(&f.host,"project").unwrap();
        let config = crate::launch::config_inputs(&f.host.home,&launch,&BTreeMap::new());
        let mut current = areal_config::models::read(&config,&[reference.into()]).unwrap();
        current.data[0].api_key_env = Some(reference.into());
        let written = areal_config::models::write(&config,areal_config::models::ModelConfigurationUpdate {
            expected_revision:current.revision,data:current.data,default_model:current.default_model,
        },&[reference.into()]).unwrap();
        f.host.changed();
        read.reply(f.proof("old",0));
        f.call("areal/server/modelConfiguration/read").await.reply(f.proof("old",0));
        f.call("areal/server/status").await.reply(json!({"restartSafe":true}));
        let apply = f.call("areal/server/modelConfiguration/apply").await;
        assert_eq!(apply.request["params"]["credentials"][reference],"synthetic-model-application-key");
        let id = apply.request["params"]["requestId"].as_str().unwrap().to_owned();
        let mut result = f.proof(&written.revision,1);
        result["credentialStates"]["fixture"] = json!("available");
        apply.reply(result.clone());
        let read = f.call("areal/server/modelConfiguration/read").await;
        let mut proof = result.clone();
        proof["operation"] = json!({"requestId":id,"state":"applied","result":result});
        let mut changes = f.host.changes.subscribe();
        read.reply(proof);
        tokio::time::timeout(Duration::from_secs(5),async {
            while f.session.model_application.read()["kind"] != "applied" { changes.changed().await.unwrap(); }
        }).await.unwrap();
        let journal = f.host.journal.native_snapshot(&scope("project")).await.unwrap().1;
        assert!(journal["outcomes"][id]["response"]["result"].is_object());
        assert!(!journal.to_string().contains("synthetic-model-application-key"));
        assert!(!std::fs::read_to_string(&f.path).unwrap().contains("synthetic-model-application-key"));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn missing_environment_key_does_not_reapply_the_loaded_revision_on_catalog_changes() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            std::fs::OpenOptions::new()
                .append(true)
                .open(&f.path)
                .and_then(|mut file| {
                    use std::io::Write;
                    writeln!(file, "api_key_env='MISSING_TEST_MODEL_CREDENTIAL'")
                })
                .unwrap();
            let revision = desired(&f.host, &f.session)
                .await
                .unwrap()
                .unwrap()
                .document
                .revision;
            let mut changes = f.host.changes.subscribe();
            let read = f.call("areal/server/modelConfiguration/read").await;
            read.reply(f.proof(&revision, 1));
            tokio::time::timeout(Duration::from_secs(2), async {
                while f.session.model_application.read()["kind"] != "failed" {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            f.session.model_revision.set(1);
            f.host.changed();
            let mut proof = f.proof(&revision, 1);
            proof["credentialStates"]["fixture"] = json!("available");
            f.call("areal/server/modelConfiguration/read")
                .await
                .reply(proof);
            tokio::time::timeout(Duration::from_secs(2), async {
                while f.session.model_application.read()["kind"] != "applied" {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            assert!(
                f.host
                    .journal
                    .native_snapshot(&scope("project"))
                    .await
                    .unwrap()
                    .1["outcomes"]
                    .as_object()
                    .unwrap()
                    .is_empty()
            );
        })
        .await;
}

impl Fixture {
    async fn with_setup() -> Self {
        let f = Self::new().await;
        f.runner.abort();
        tokio::task::yield_now().await;
        let mut launch = inputs(&f.host, "project").unwrap();
        launch.config_home = f.host.home.clone();
        storage::write(
            &f.host
                .home
                .join("host/launch")
                .join(storage::digest(b"project"))
                .join("inputs.json"),
            &launch,
        )
        .unwrap();
        f
    }
    async fn add_setup(&self, provider: &str, source: Option<String>) {
        let mut op = crate::workbench_owner::setup::tests::commit(&self.host.registry);
        op.provider_id = provider.into();
        op.source_id = source;
        self.host.registry.commit_setup(op).await.unwrap();
    }
    async fn check_setup(&mut self, revision: &str) -> Result<()> {
        let host = self.host.clone();
        let session = self.session.clone();
        let job = tokio::task::spawn_local(async move { pass(&host, &session).await });
        let read = self.call("areal/server/modelConfiguration/read").await;
        let mut proof = self.proof(revision, 1);
        proof["credentialStates"]["prov_b"] = json!("available");
        read.reply(proof);
        job.await.unwrap()
    }
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_hot_apply_isolates_foreign_and_disabled_providers() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::with_setup().await;
            let b = desired(&f.host, &f.session).await.unwrap().unwrap().source;
            let a = crate::workbench_owner::setup::tests::source(&f.host.registry);
            f.add_setup("prov_a", Some(a)).await;
            f.add_setup("unused", Some(b.clone())).await;
            f.add_setup("prov_b", Some(b)).await;
            let launch = inputs(&f.host, "project").unwrap();
            let config = crate::launch::config_inputs(&f.host.home, &launch, &BTreeMap::new());
            let mut doc = areal_config::models::read(&config, &[]).unwrap();
            let unused = doc.data.iter_mut().find(|p| p.id == "unused").unwrap();
            unused.enabled = false;
            unused.endpoint = "https://example.org/changed/chat/completions".into();
            let name = unused.api_key_env.clone().unwrap();
            let doc = areal_config::models::write(
                &config,
                areal_config::models::ModelConfigurationUpdate {
                    expected_revision: doc.revision,
                    data: doc.data,
                    default_model: doc.default_model,
                },
                &[],
            )
            .unwrap();
            let d = desired(&f.host, &f.session).await.unwrap().unwrap();
            assert_eq!(d.providers.unavailable.len(), 2);
            assert_eq!(
                d.providers.unavailable[&name],
                crate::CredentialBinding::TargetChanged
            );
            f.check_setup(&doc.revision).await.unwrap();
            assert_eq!(f.session.model_application.read()["kind"], "applied");
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .credentials
                .insert(name.clone(), "held".into());
            assert!(desired(&f.host, &f.session).await.is_err());
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .credentials
                .remove(&name);
            let mut update = areal_config::models::ModelConfigurationUpdate {
                expected_revision: doc.revision,
                data: doc.data,
                default_model: doc.default_model,
            };
            update
                .data
                .iter_mut()
                .find(|p| p.id == "unused")
                .unwrap()
                .enabled = true;
            areal_config::models::write(&config, update, &[]).unwrap();
            assert!(desired(&f.host, &f.session).await.is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_hot_apply_propagates_vault_error() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::with_setup().await;
            f.add_setup("prov_b", None).await;
            let revision = desired(&f.host, &f.session)
                .await
                .unwrap()
                .unwrap()
                .document
                .revision;
            f.host.registry.vault.locked.set(true);
            let err = f.check_setup(&revision).await.unwrap_err();
            assert_eq!(
                err.downcast_ref::<crate::wire::Error>().unwrap().code,
                "storageLocked"
            );
        })
        .await;
}

enum SaveCase {
    ProjectWithKey,
    ProjectlessNoAuth,
    SameHome,
    ExternalCli,
    ExternalAfterWorktree,
    OtherWorkspace,
    WorkbenchAlias,
    LaunchAlias,
}

async fn native_save(case: SaveCase) -> Result<()> {
    use crate::server::{provider_catalog::Providers, workbench_utility};
    let split = !matches!(case, SaveCase::SameHome);
    let projectless = matches!(case, SaveCase::ProjectlessNoAuth);
    let external = matches!(
        case,
        SaveCase::ExternalCli | SaveCase::ExternalAfterWorktree | SaveCase::OtherWorkspace
    );
    let root = tempfile::tempdir()?;
    let mut base = crate::server::schedules::tests::fixture(root.path());
    Rc::get_mut(&mut base.registry).unwrap().vault =
        crate::vault::Vault::isolated_files(&base.home);
    let source = base.identity.host_id.clone();
    storage::write(&base.home.join("host/identity.json"), &source)?;
    let native = base.home.join("workbench/native");
    storage::private_dir(&native)?;
    let config = if split {
        root.path().canonicalize()?.join("config")
    } else {
        base.home.clone()
    };
    storage::private_dir(&config)?;
    let alias = config.with_file_name("config-alias");
    let mut options = json!({"home":native,"configHome":config});
    let mut launch_home = config.clone();
    if matches!(case, SaveCase::WorkbenchAlias | SaveCase::LaunchAlias) {
        std::os::unix::fs::symlink(&config, &alias)?;
        if matches!(case, SaveCase::WorkbenchAlias) {
            options["configHome"] = json!(alias);
        } else {
            launch_home = alias;
        }
    }
    base.gateway
        .workbench
        .set_test_source_and_options(&source, options.clone());
    let keyed = external || matches!(case, SaveCase::ProjectWithKey);
    let registration = base.slots.borrow()["project"].registration.clone();
    let id = if external { "other-project" } else { "project" };
    let mut row = json!({"id":id,"root":registration.workspace,"projectless":projectless});
    if matches!(case, SaveCase::OtherWorkspace) {
        let other = native.join("other/workspace");
        storage::private_dir(&other)?;
        row = json!({"id":registration.project_id,"root":other.canonicalize()?});
    }
    storage::write(&native.join("projects.json"), &json!([row]))?;
    let mut f = Fixture::connected(root, base, launch_home.join("config.toml"), false).await;
    f.runner.abort();
    if matches!(case, SaveCase::ExternalAfterWorktree) {
        assert!(desired(&f.host, &f.session).await?.is_none());
        Box::pin(crate::server::worktree_catalog::register_test_worktree(
            &f.host,
            &source,
            id,
            inputs(&f.host, "project")?,
        ))
        .await?;
    }
    let initial = workbench_utility::models_catalog(&f.host, &source, &options)?;
    let config_inputs =
        crate::launch::config_inputs(&f.host.home, &inputs(&f.host, "project")?, &BTreeMap::new());
    let before = areal_config::models::read(&config_inputs, &[])?;
    let command = uuid::Uuid::new_v4().to_string();
    let mut request = json!({"operation":"save","expectedRevision":initial["revision"],
        "authentication":if keyed {"apiKey"} else {"none"},
        "provider":{"name":"Example","baseUrl":"https://example.invalid/v1","protocol":"responses",
            "enabled":true,"models":[{"id":"fresh","enabled":true}]}});
    if keyed {
        request["apiKey"] = json!("synthetic-test-value");
    }
    let providers = Rc::new(Providers::default());
    let saved = providers
        .write(&f.host, &source, &command, "fixture", &request)
        .await?;
    let journal = f.host.journal.native_snapshot(&scope("project")).await?.1;
    let intent = &journal["outcomes"][&command];
    let target = desired(&f.host, &f.session).await?;
    if external {
        assert!(intent.is_null(), "external CLI received a model intent");
        assert!(target.is_none());
        let rows = crate::server::worktree_catalog::saved_projects(&native)?;
        if matches!(case, SaveCase::OtherWorkspace) {
            assert_eq!(rows, vec![row]);
        } else {
            assert!(!rows.iter().any(|row| row["id"] == registration.project_id));
        }
        pass(&f.host, &f.session).await?;
        assert!(f.calls.try_recv().is_err());
        return Ok(());
    }
    // Core 以启动时的文件路径计算修订号，目录别名指向相同文件也会有不同版本。
    let core = areal_config::models::read(&config_inputs, &[])?;
    let aliased = matches!(case, SaveCase::WorkbenchAlias | SaveCase::LaunchAlias);
    assert_eq!(saved["revision"] != core.revision, aliased);
    assert_eq!(intent["params"]["targetRevision"], core.revision);
    let target = target.context("missing background model binding")?;
    assert_eq!(target.source, source);
    assert_eq!(target.stamp["intent"], command);
    assert_eq!(target.document.revision, core.revision);
    assert_eq!(saved["data"][0]["models"][0]["id"], "fresh");
    assert_eq!(saved["projects"][0]["connected"], true);
    // 保存后的目录检查和后台应用各自读取当前代际。
    let old = f.proof(&before.revision, 0);
    f.call("areal/server/modelConfiguration/read")
        .await
        .reply(old.clone());
    let (host, session) = (f.host.clone(), f.session.clone());
    let job = tokio::task::spawn_local(async move { pass(&host, &session).await });
    f.call("areal/server/modelConfiguration/read")
        .await
        .reply(old);
    f.call("areal/server/status")
        .await
        .reply(json!({"restartSafe":true}));
    let apply = f.call("areal/server/modelConfiguration/apply").await;
    let params = &apply.request["params"];
    assert_eq!(params["expectedGeneration"], "generation");
    assert_eq!(params["targetRevision"], core.revision);
    let mut proof = f.proof(&target.document.revision, 1);
    if keyed {
        let provider = &saved["data"][0];
        assert_eq!(
            params["credentials"][provider["apiKeyEnv"].as_str().unwrap()],
            request["apiKey"]
        );
        proof["credentialStates"][provider["id"].as_str().unwrap()] = json!("available");
    } else {
        assert_eq!(params["credentials"], json!({}));
    }
    let id = params["requestId"].clone();
    apply.reply(proof.clone());
    let read = f.call("areal/server/modelConfiguration/read").await;
    assert_eq!(read.request["params"]["requestId"], id);
    proof["operation"] = json!({"requestId":id,"state":"applied","result":proof});
    read.reply(proof);
    job.await??;
    assert_eq!(
        f.session.model_application.read(),
        json!({"kind":"applied","revision":core.revision})
    );
    if aliased {
        providers.recheck(&f.host, &source)?;
        let read = f.call("areal/server/modelConfiguration/read").await;
        let mut changes = f.host.changes.subscribe();
        read.reply(f.proof(&core.revision, 1));
        tokio::time::timeout(Duration::from_secs(5), changes.changed()).await??;
        let status = providers.read(&f.host, &source)?;
        assert_eq!(status["projects"][0]["applied"], true);
        assert_eq!(status["revision"], saved["revision"]);
    }
    if split {
        storage::write(&native.join("projects.json"), &json!([]))?;
        assert!(!f.host.project_uses_shared_config(&registration));
        assert!(desired(&f.host, &f.session).await?.is_none());
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn native_save_split_projectless_no_auth() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::ProjectlessNoAuth))
        .await
}
#[tokio::test(flavor = "current_thread")]
async fn native_save_split_project_with_key() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::ProjectWithKey))
        .await
}
#[tokio::test(flavor = "current_thread")]
async fn native_save_rejects_same_id_and_basename_in_another_directory() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::OtherWorkspace))
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn native_save_same_home() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::SameHome))
        .await
}
#[tokio::test(flavor = "current_thread")]
async fn native_save_excludes_external_cli_in_same_workspace() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::ExternalCli))
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn native_save_excludes_external_cli_after_worktree_registration() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::ExternalAfterWorktree))
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn native_save_accepts_config_directory_alias_on_either_side() -> Result<()> {
    LocalSet::new()
        .run_until(native_save(SaveCase::WorkbenchAlias))
        .await?;
    LocalSet::new()
        .run_until(native_save(SaveCase::LaunchAlias))
        .await
}

#[tokio::test]
async fn r2_model_intent_and_apply_share_one_revision_order() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = crate::server::schedules::tests::fixture(root.path());
    let scope = scope("project");
    host.journal.native_revision(&scope).await?;
    let apply = json!({"method":"areal/server/modelConfiguration/apply","params":{"requestId":"apply"},"operationId":"apply","rustOwner":true});
    let record = intent(&host, "project", "source", "command", "target");
    let (record, submit) =
        tokio::join!(biased; record,host.journal.native_admit(&scope,apply.clone(),false));
    submit?;
    record?;
    intent(&host, "project", "source", "command", "target").await?;
    assert!(
        intent(&host, "project", "source", "command", "changed")
            .await
            .is_err()
    );
    let (revision, snapshot) = host.journal.native_snapshot(&scope).await?;
    assert_eq!(revision, 2);
    assert_eq!(snapshot["pending"][0], apply);
    assert_eq!(snapshot["outcomes"]["command"]["intentRevision"], 1);
    Ok(())
}

#[tokio::test]
async fn r2_intent_during_live_apply_preserves_both_outcomes() -> Result<()> {
    LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.runner.abort();
            let (host, session) = (f.host.clone(), f.session.clone());
            let job = tokio::task::spawn_local(async move { pass(&host, &session).await });
            f.call("areal/server/modelConfiguration/read")
                .await
                .reply(f.proof("old", 0));
            f.call("areal/server/status")
                .await
                .reply(json!({"restartSafe":true}));
            let apply = f.call("areal/server/modelConfiguration/apply").await;
            let id = apply.request["params"]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            let target = apply.request["params"]["targetRevision"]
                .as_str()
                .unwrap()
                .to_owned();
            let mut proof = f.proof(&target, 1);
            apply.reply(proof.clone());
            let read = f.call("areal/server/modelConfiguration/read").await;
            assert_eq!(read.request["params"]["requestId"], id);
            proof["operation"] = json!({"requestId":id,"state":"applied","result":proof});
            read.reply(proof);
            let (intent, settled) =
                tokio::join!(biased; intent(&f.host,"project","source","command",&target),job);
            intent?;
            settled??;
            let (_, snapshot) = f.host.journal.native_snapshot(&scope("project")).await?;
            assert_eq!(snapshot["pending"], json!([]));
            assert_eq!(snapshot["outcomes"][&id]["status"], "completed");
            assert_eq!(snapshot["outcomes"]["command"]["status"], "completed");
            Ok(())
        })
        .await
}
