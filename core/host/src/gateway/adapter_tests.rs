use super::*;
use crate::server::gateway_owner::session::adapter::{
    Admission, AgentAdapter, Binding, Call, Receipt,
};
use areal_protocol::host::{
    ModelSummary, ModelSummaryFieldSupportedParams as Params,
    RemoteProjectModelsPageParams as Query, RemoteProjectModelsPageResult as Page,
    SessionCapabilityFlags as Flags,
};
use std::cell::{Cell, RefCell};

#[derive(Default)]
struct FakeAdapter {
    calls: RefCell<Vec<&'static str>>,
    approval: Cell<bool>,
    version: Cell<u64>,
    lost: Cell<bool>,
    unavailable: Cell<bool>,
    oversize: Cell<bool>,
    dispatched: RefCell<Option<(Binding, String)>>,
}
impl FakeAdapter {
    fn record(&self, name: &'static str) -> Receipt {
        self.calls.borrow_mut().push(name);
        Receipt::Bound(Some(Admission {
            accepted: true,
            turn_id: None,
        }))
    }
}

#[async_trait::async_trait(?Send)]
impl AgentAdapter for FakeAdapter {
    fn probe(&self, _: &Session, _: &str) -> Result<Flags> {
        Ok(Flags {
            history: true,
            resume: true,
            receipt_lookup: true,
            cancel: true,
            approval: self.approval.get(),
            tools: true,
            attachments: false,
            watch: false,
            browser: false,
            terminal: false,
            tasks: false,
            model_params: false,
        })
    }
    async fn open(&self, _: &mut Session, c: Call<'_>) -> Result<Receipt> {
        assert_eq!(c.binding.unwrap().backend_id, "fake");
        Ok(self.record("open"))
    }
    async fn list_models(&self, s: &Session, project: &str, q: &Query) -> Result<Page> {
        let models = (0..257)
            .map(|i| ModelSummary {
                id: i.to_string(),
                provider: "fake".into(),
                display_name: "页".repeat(256),
                available: true,
                supported_params: Params {
                    temperature: true,
                    max_output_tokens: false,
                    context_window_tokens: false,
                    reasoning_effort: false,
                    reasoning_summary: false,
                    service_tier: false,
                },
            })
            .collect();
        let mut page = s.paginate(
            q,
            Page {
                project_id: project.into(),
                backend_id: "fake".into(),
                catalog_revision: self.version.get().to_string(),
                models: vec![],
                next_cursor: None,
                service_generation: None,
                features: None,
                session_capabilities: s
                    .capabilities_v1
                    .then(|| s.effective(project, "fake", self))
                    .transpose()?,
            },
            models,
        )?;
        if self.oversize.get() {
            page.models[0].display_name = "x".repeat(crate::wire::MAX_FRAME);
        }
        Ok(page)
    }
    async fn submit(&self, s: &mut Session, c: Call<'_>) -> Result<Receipt> {
        if c.request["params"]["expectedConfigRevision"] != 1 {
            return Ok(Receipt::Bound(Some(Admission {
                accepted: false,
                turn_id: None,
            })));
        }
        let row = s
            .command_record(c.project, text(c.request, "commandId")?)
            .await?
            .unwrap();
        assert_eq!(row["dispatchStarted"], true);
        assert_eq!(row["operationId"], c.operation.unwrap());
        self.dispatched.replace(Some((
            c.binding.unwrap().clone(),
            c.operation.unwrap().into(),
        )));
        self.calls.borrow_mut().push("submit");
        ensure!(!self.lost.get(), "ack lost");
        Ok(Receipt::Bound(Some(Admission {
            accepted: true,
            turn_id: Some("turn".into()),
        })))
    }
    async fn events(&self, _: &mut Session, _: Call<'_>) -> Result<Value> {
        self.record("events");
        Ok(json!({"sequence":1,"subscriptionId":"fake-sub"}))
    }
    async fn decide(&self, _: &mut Session, _: Call<'_>) -> Result<Receipt> {
        Ok(self.record("decide"))
    }
    async fn interrupt(&self, _: &mut Session, _: Call<'_>) -> Result<Receipt> {
        Ok(self.record("interrupt"))
    }
    async fn reconcile(
        &self,
        _: &Session,
        _: &str,
        b: Option<&Binding>,
        row: &Value,
    ) -> Result<Receipt> {
        assert_eq!(
            self.dispatched.borrow().as_ref(),
            Some(&(b.unwrap().clone(), text(row, "operationId")?.to_owned()))
        );
        self.calls.borrow_mut().push("reconcile");
        if self.unavailable.get() {
            return Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into());
        }
        Ok(if self.lost.get() {
            Receipt::Bound(None)
        } else {
            Receipt::Bound(Some(Admission {
                accepted: true,
                turn_id: Some("turn".into()),
            }))
        })
    }
    fn drain(&self, _: &mut Session, c: Call<'_>) -> Result<Value> {
        assert_eq!(c.request["params"], json!({"subscriptionId":"fake-sub"}));
        assert_eq!(
            &self.dispatched.borrow().as_ref().unwrap().0,
            c.binding.unwrap()
        );
        self.record("drain");
        Ok(json!({"closed":true}))
    }
}

fn negotiated(f: &Fixture) -> Session {
    let mut s = f.session("a");
    s.capabilities_v1 = true;
    s.catalog_v1 = true;
    s.gui_read = true;
    s
}
fn command(f: &Fixture, method: &str, params: Value) -> Value {
    f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()))
}

#[tokio::test(flavor = "current_thread")]
async fn adapter_contract() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.grant("a", |grant| {
                grant["capabilities"] = json!(["observe", "answer", "submit", "interrupt"])
            });
            let fake = Rc::new(FakeAdapter::default());
            fake.approval.set(true);
            f.host
                .gateway
                .adapters
                .borrow_mut()
                .insert("fake".into(), fake.clone());
            let mut s = negotiated(&f);
            let data = f.host.slots.borrow()["project"]
                .registration
                .data_dir
                .clone();
            let lock = data.join("owner.lock");
            assert!(!lock.exists());
            let create = command(&f, "session.create", json!({"backendId":"fake"}));
            let opened = s.request(&create).await.unwrap();
            assert_eq!(opened["sessionCapabilities"]["backendId"], "fake");
            assert!(opened.get("nativeRequestId").is_none());
            let thread = &opened["threadId"];
            let generation = &opened["serviceGeneration"];
            let revision = &opened["sessionCapabilities"]["capabilitiesRevision"];
            let page = |params| f.request("project.models.page", params, None);
            assert_eq!(s.request(&page(json!({"backendId":""}))).await.unwrap_err().to_string(),"INVALID_PARAMS");
            fake.oversize.set(true);
            assert_eq!(s.request(&page(json!({"backendId":"fake"}))).await.unwrap_err().to_string(),"LIMIT_EXCEEDED");
            fake.oversize.set(false);
            let mut query = json!({"backendId":"fake","maxBytes":32768});
            let first = s.request(&page(query.clone())).await.unwrap();
            let mut ids = vec![];
            let mut total = 0;
            loop {
                let result = s.request(&page(query.clone())).await.unwrap();
                assert_eq!(result["catalogRevision"], first["catalogRevision"]);
                let bytes = serde_json::to_vec(&result).unwrap().len();
                assert!(bytes <= 32768);
                total += bytes;
                ids.extend(
                    result["models"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|m| m["id"].as_str().unwrap().parse::<usize>().unwrap()),
                );
                let Some(cursor) = result.get("nextCursor") else {
                    break;
                };
                query["cursor"] = cursor.clone();
                query["catalogRevision"] = result["catalogRevision"].clone();
            }
            assert_eq!(ids, (0..257).collect::<Vec<_>>());
            assert!(total > 128 * 1024);
            fake.version.set(2);
            for params in [
                json!({"backendId":"fake","cursor":first["nextCursor"]}),
                json!({"backendId":"fake","catalogRevision":first["catalogRevision"]}),
            ] {
                assert_eq!(
                    s.request(&page(params)).await.unwrap_err().to_string(),
                    "TARGET_CHANGED"
                );
            }
            let oversized = s
                .request(&page(json!({"backendId":"fake","maxBytes":800})))
                .await
                .unwrap_err();
            let error = oversized.downcast_ref::<crate::wire::Error>().unwrap();
            assert_eq!(
                (error.code, error.detail.as_deref()),
                ("LIMIT_EXCEEDED", Some("models[0]"))
            );
            let write = |method: &str, mut params: Value| {
                params["threadId"] = thread.clone();
                let mut req = command(&f, method, params);
                req["context"]["serviceGeneration"] = generation.clone();
                req
            };
            let send = write(
                "session.send",
                json!({"expectedConfigRevision":1,"text":"hello","capabilitiesRevision":revision}),
            );
            fake.approval.set(false);
            assert_eq!(
                s.request(&send).await.unwrap_err().to_string(),
                "TARGET_CHANGED"
            );
            let denied = write(
                "session.send",
                json!({"expectedConfigRevision":1,"text":"hello"}),
            );
            assert_eq!(
                s.request(&denied).await.unwrap_err().to_string(),
                "CAPABILITY_UNAVAILABLE"
            );
            assert!(
                s.command_record(&f.alias, denied["commandId"].as_str().unwrap()).await
                    .unwrap()
                    .is_none()
            );
            assert_eq!(*fake.calls.borrow(), ["open"]);
            fake.approval.set(true);
            let sent = s.request(&send).await.unwrap();
            assert_eq!(sent["turnId"], "turn");
            let subscription = s.request(&f.request("session.open",json!({"threadId":thread}),None)).await.unwrap();
            assert_eq!(subscription["sequence"],1);
            let approval = json!({"decision":"allowOnce","turnId":"turn","interactionId":"one","argumentsDigest":"a".repeat(64),"reviewToken":"review"});
            let mut extra = write("turn.stop",json!({"expectedTurnId":"turn"}));
            extra["context"]["extra"]=json!(true);
            let mut no_token = approval.clone();
            no_token.as_object_mut().unwrap().remove("reviewToken");
            let mut invalid = vec![
                extra,
                write("interaction.respond", no_token.clone()),
                write("turn.stop",json!({})),
                write("turn.stop",json!({"expectedTurnId":"x".repeat(129)})),
                write("turn.stop",json!({"expectedTurnId":"turn","extra":true})),
                write("session.send",json!({"text":"x".repeat(65537),"expectedConfigRevision":1})),
            ];
            for (field,value) in [
                ("extra",json!(true)),("turnId",json!("")),("interactionId",json!("x".repeat(129))),
                ("decision",json!("approve")),("argumentsDigest",json!("g".repeat(64))),
                ("reviewToken",json!("x".repeat(2049))),("answers",json!({"answer":"yes"}))
            ] {
                let mut params=approval.clone();
                params[field]=value;
                invalid.push(write("interaction.respond",params));
            }
            for bad in invalid {
                assert_eq!(s.request(&bad).await.unwrap_err().to_string(),"INVALID_PARAMS");
                assert!(s.command_record(&f.alias,bad["commandId"].as_str().unwrap()).await.unwrap().is_none());
            }
            let key = "x".repeat(s.command_pending_bytes());
            let oversized = write("interaction.respond", json!({
                "turnId":"turn", "interactionId":"one", "reviewToken":"review",
                "answers":{(key):"answer"}
            }));
            assert_eq!(s.request(&oversized).await.unwrap_err().to_string(),"LIMIT_EXCEEDED");
            no_token["decision"] = json!("deny");
            no_token["interactionId"] = json!("two");
            let answer = json!({
                "turnId":"turn", "interactionId":"three", "reviewToken":"review",
                "answers":{"choice":"yes"}
            });
            for (method, params) in [
                ("interaction.respond", approval),
                ("interaction.respond", no_token),
                ("interaction.respond", answer),
                ("turn.stop", json!({"expectedTurnId":"turn"})),
            ] {
                let receipt=s.request(&write(method, params)).await.unwrap();
                assert_eq!(receipt["admissionState"],"accepted");
                assert!(receipt.get("sessionCapabilities").is_none());
            }
            let lookup = |req: &Value| {
                f.request("command.read", json!({"commandId":req["commandId"]}), None)
            };
            assert_eq!(s.request(&lookup(&send)).await.unwrap(), sent);
            assert_eq!(
                s.request(&f.request("subscription.close",json!({"subscriptionId":subscription["subscriptionId"]}),None)).await.unwrap()["closed"],
                true
            );
            assert_eq!(
                *fake.calls.borrow(),
                [
                    "open",
                    "submit",
                    "events",
                    "decide",
                    "decide",
                    "decide",
                    "interrupt",
                    "drain"
                ]
            );
            let crash = write(
                "session.send",
                json!({"expectedConfigRevision":1,"text":"lost"}),
            );
            fake.lost.set(true);
            let unknown = s.request(&crash).await.unwrap();
            assert_eq!(unknown["submissionUnknown"], true);
            let conflict = write("session.send",json!({"expectedConfigRevision":1,"text":"new"}));
            assert_eq!(s.request(&conflict).await.unwrap_err().to_string(),"SUBMISSION_UNKNOWN");
            assert_eq!(fake.calls.borrow().iter().filter(|n| **n=="submit").count(),2);
            drop(s);
            let mut s = negotiated(&f);
            assert_eq!(s.request(&crash).await.unwrap(), unknown);
            assert_eq!(s.request(&lookup(&crash)).await.unwrap(), unknown);
            fake.unavailable.set(true);
            let before=s.command_record(&f.alias,crash["commandId"].as_str().unwrap()).await.unwrap();
            assert_eq!(s.request(&lookup(&crash)).await.unwrap(),unknown);
            fake.unavailable.set(false);
            f.host.gateway.adapters.borrow_mut().clear();
            for (request,expected) in [(&crash,&unknown),(&send,&sent)] {
                let mut saved=expected.clone();
                saved.as_object_mut().unwrap().remove("sessionCapabilities");
                assert_eq!(s.request(&lookup(request)).await.unwrap(),saved);
                assert_eq!(s.request(request).await.unwrap(),saved);
            }
            assert_eq!(s.command_record(&f.alias,crash["commandId"].as_str().unwrap()).await.unwrap(),before);
            f.host
                .gateway
                .adapters
                .borrow_mut()
                .insert("fake".into(), fake.clone());
            fake.lost.set(false);
            let recovered = s.request(&lookup(&crash)).await.unwrap();
            assert_eq!(recovered["admissionState"], "accepted");
            assert_eq!(recovered["operationId"], unknown["operationId"]);
            assert!(recovered.get("nativeRequestId").is_none());
            assert_eq!(
                fake.calls
                    .borrow()
                    .iter()
                    .filter(|n| **n == "submit")
                    .count(),
                2
            );
            assert!(!lock.exists());
            assert!(f.calls.try_recv().is_err());
        })
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn adapter_negotiation_and_unknown_backend() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut old = f.session("a");
            let mut new = negotiated(&f);
            assert!(old.describe(true).get("negotiatedCapabilities").is_none());
            assert!(
                new.describe(true)["negotiatedCapabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("modelsCatalogV1"))
            );
            let page = f.request("project.models.page", json!({}), None);
            assert_eq!(
                old.request(&page).await.unwrap_err().to_string(),
                "CAPABILITY_UNAVAILABLE"
            );
            let unknown = command(&f, "session.create", json!({"backendId":"unconfigured"}));
            for s in [&mut old, &mut new] {
                let error = s.request(&unknown).await.unwrap_err();
                assert_eq!(
                    error.downcast_ref::<crate::wire::Error>().unwrap().stage,
                    Some("backendId")
                );
            }
            assert!(f.calls.try_recv().is_err());
        })
        .await
}
