use super::*;
use crate::server::{schedule_connection::browser_callback, schedules::tests::fixture};
use BrowserProvider::*;

const PREPARE: &str = "areal/browser/prepare";
const CALL: &str = "item/tool/call";

fn local(
    router: &Router,
    tx: &mpsc::Sender<Value>,
    method: &str,
    mut params: Value,
) -> Result<Value> {
    params["parentConnectionId"] = json!("parent");
    params["viewGen"] = json!(1);
    params["expectedGeneration"] = json!("host");
    router.local(
        "host",
        "native",
        tx,
        &crate::wire::Request {
            version: 1,
            id: "1".into(),
            method: method.into(),
            params,
        },
    )
}

fn register(router: &Router, tx: &mpsc::Sender<Value>) -> Value {
    router.parent("parent");
    local(
        router,
        tx,
        "browser.native.register",
        json!({"projectId":"project","origin":"https://example.org","captureGranted":true}),
    )
    .unwrap();
    local(
        router,
        tx,
        "browser.native.focusChanged",
        json!({"focused":true}),
    )
    .unwrap()
}

fn call(op: &str, p: Value) -> Value {
    json!({"threadId":"thread","turnId":"turn","itemId":"item","hostGeneration":"core","callId":uuid(),"tool":"browser_v1","arguments":{"operation":op,"parameters":p}})
}

#[tokio::test]
async fn registration_does_not_enable_writes_or_publish_scheduling_readiness() {
    let root = tempfile::tempdir().unwrap();
    let host = Rc::new(fixture(root.path()));
    let router = &host.browsers().router;
    let (tx, _rx) = mpsc::channel(2);
    assert!(
        local(
            router,
            &tx,
            "browser.native.focusChanged",
            json!({"focused":true})
        )
        .is_err()
    );
    assert_eq!(
        register(router, &tx),
        json!({"nativeWebViewWriteReady":false})
    );
    let provider = router.choose("project", "g", None, "parent").unwrap();
    assert!(matches!(provider, HostChromium));
    assert!(
        host.schedules
            .connections
            .frontend_browser_lease(&host, &provider, "project")
            .await
            .unwrap()
            .is_none()
    );
    let error = browser_callback(
        &host,
        "project",
        "g",
        None,
        CALL,
        &call("describe", json!({})),
        || true,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("Browser runtime missing"));
    router.test_write_ready.set(true);
    for source in ["", "background", "paired", "remote"] {
        assert!(matches!(
            router.choose("project", "g", None, source).unwrap(),
            HostChromium
        ));
    }
}

#[tokio::test]
async fn private_provider_config_disables_old_tools_without_chromium() {
    for mode in ["disabledForExternalMcp", "hostChromium", "auto"] {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(fixture(root.path()));
        let router = &host.browsers().router;
        let path = host.home.join("host/browser-provider.json");
        areal_local_service::storage::write(&path, &json!({"browserProviderMode":mode})).unwrap();
        router.configure(&path);
        let (tx, _rx) = mpsc::channel(2);
        register(router, &tx);
        router.test_write_ready.set(true);
        let provider = router.choose("project", "g", None, "parent").unwrap();
        match mode {
            "auto" => assert!(matches!(provider, NativeWebView(_))),
            "hostChromium" => assert!(matches!(provider, HostChromium)),
            _ => {
                assert!(matches!(provider, DisabledForExternalMcp));
                assert!(
                    host.schedules
                        .connections
                        .frontend_browser_lease(&host, &provider, "project")
                        .await
                        .unwrap()
                        .is_none()
                );
                for method in [PREPARE, CALL] {
                    let result = browser_callback(
                        &host,
                        "project",
                        "g",
                        None,
                        method,
                        &call("describe", json!({})),
                        || true,
                    )
                    .await
                    .unwrap();
                    assert!(
                        result["error"] == "PROVIDER_DISABLED_BY_USER"
                            || result["structuredContent"]["code"] == "PROVIDER_DISABLED_BY_USER"
                    );
                }
            }
        }
    }
}

struct Case {
    _root: tempfile::TempDir,
    host: Host,
    tx: mpsc::Sender<Value>,
    rx: mpsc::Receiver<Value>,
    page: Rc<NativePage>,
    current: Cell<bool>,
}

impl Case {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let host = fixture(root.path());
        assert!(host.browsers().runtime_status().dependency.is_some());
        let router = &host.browsers().router;
        router.test_write_ready.set(true);
        let (tx, rx) = mpsc::channel(2);
        register(router, &tx);
        let provider = router.choose("project", "g", None, "parent").unwrap();
        let NativeWebView(page) = provider.clone() else {
            panic!()
        };
        let pending = router
            .pending("project", "g", "req", provider.clone())
            .unwrap();
        assert!(router.pending("project", "g", "req", HostChromium).is_err());
        assert!(
            router
                .pending("project", "g", "other", provider.clone())
                .is_err()
        );
        drop(pending);
        assert!(router.bound("project", "g", "thread").is_none());
        router
            .pending("project", "g", "req", provider)
            .unwrap()
            .commit(router, "thread", Some("lease"));
        assert!(router.pending.borrow().is_empty());
        assert!(
            router
                .pending_turn("project", "g", "thread", &HostChromium, "lease")
                .is_err()
        );
        assert!(router.bound("project", "next", "thread").is_none());
        assert!(
            router
                .choose("project", "g", Some("thread"), "remote")
                .is_err()
        );
        Self {
            _root: root,
            host,
            tx,
            rx,
            page,
            current: Cell::new(true),
        }
    }

    async fn prepare(&self, mut request: Value) -> Value {
        let plan = browser_callback(
            &self.host,
            "project",
            "g",
            Some("lease"),
            PREPARE,
            &request,
            || true,
        )
        .await
        .unwrap();
        assert_eq!(plan["operation"], request["arguments"]["operation"]);
        assert!(plan["preparedActionId"].is_string());
        request["browserApproval"] = json!({"plan":plan});
        request
    }

    async fn dispatch(&mut self, request: &Value, fault: &str) -> Value {
        let router = &self.host.browsers().router;
        let rpc = browser_callback(
            &self.host,
            "project",
            "g",
            Some("lease"),
            CALL,
            request,
            || self.current.get(),
        );
        let peer = async {
            let event = self.rx.recv().await.unwrap();
            assert!(router.current_exec("native", &event));
            let _: protocol::BrowserNativeExec = serde_json::from_value(event.clone()).unwrap();
            let input = &event["params"];
            assert_eq!(input["callId"], request["callId"]);
            let reply = |mut p: Value| {
                p["execId"] = input["execId"].clone();
                local(router, &self.tx, "browser.native.result", p).unwrap();
            };
            match fault {
                "drop" => {
                    router.disconnect("native");
                    return;
                }
                "dual" => {
                    router.disconnect("parent");
                    router.revoke_lease("lease");
                    return;
                }
                "timeout" => return,
                "takeover" => {
                    local(
                        router,
                        &self.tx,
                        "browser.native.focusChanged",
                        json!({"focused":false}),
                    )
                    .unwrap();
                    return;
                }
                "stale" => self.current.set(false),
                _ => {}
            }
            if input["op"] == "navigate" {
                let nav = &input["navigationId"];
                assert_eq!(input["oldFence"]["documentGeneration"], 1);
                if fault != "early" {
                    reply(json!({"phase":"dispatched","navigationId":nav}));
                }
                let url = if fault == "redirect" {
                    json!("https://other.org/")
                } else {
                    input["allowedTarget"].clone()
                };
                reply(
                    json!({"phase":"committed","navigationId":if fault=="wrong"{json!("other")}else{nav.clone()},"finalOrigin":target(url.as_str().unwrap()).unwrap().origin().ascii_serialization(),"finalUrl":url}),
                );
            } else {
                reply(
                    json!({"phase":"completed","observation":{"nodes":[{"role":"textbox","name":"safe","sensitive":false},{"role":"textbox","name":"secret","sensitive":true}]}}),
                );
            }
        };
        let (result, ()) = tokio::join!(rpc, peer);
        result.unwrap()
    }
}

use super::super::control::target;

#[tokio::test]
async fn planned_navigation_consumes_one_plan_and_discards_old_snapshot() {
    let mut case = Case::new();
    let page = case.page.page.clone();
    let observe = case
        .prepare(call(
            "observe",
            json!({"pageId":page,"budget":{"textBytes":128}}),
        ))
        .await;
    let result = case.dispatch(&observe, "").await;
    assert!(!result.to_string().contains("secret"));
    let snapshot: Value =
        serde_json::from_str(result["contentItems"][0]["text"].as_str().unwrap()).unwrap();
    let click = call(
        "act",
        json!({"pageId":page,"snapshotId":snapshot["snapshotId"],"action":{"kind":"click","ref":"r1"}}),
    );
    let old = case.prepare(click.clone()).await;
    let navigate = case
        .prepare(call(
            "navigate",
            json!({"pageId":page,"url":"https://example.org/new"}),
        ))
        .await;
    assert_eq!(case.dispatch(&navigate, "").await["success"], true);
    assert_eq!(case.page.document.get(), 2);
    assert!(case.page.plan.borrow().is_none());
    for (method, params) in [(CALL, &navigate), (CALL, &old), (PREPARE, &click)] {
        assert!(
            browser_callback(
                &case.host,
                "project",
                "g",
                Some("lease"),
                method,
                params,
                || true
            )
            .await
            .is_err()
        );
    }
    assert!(case.rx.try_recv().is_err());
}

#[tokio::test]
async fn independent_plans_required_for_click_fill_and_capture() {
    for action in [
        json!({"kind":"click","ref":"r1"}),
        json!({"kind":"fill","ref":"r1","value":"sample"}),
    ] {
        let mut case = Case::new();
        let page = case.page.page.clone();
        let observe = case
            .prepare(call(
                "observe",
                json!({"pageId":page,"budget":{"textBytes":128}}),
            ))
            .await;
        case.dispatch(&observe, "").await;
        let snapshot = case.page.snapshot.borrow().clone().unwrap();
        let params = call(
            "act",
            json!({"pageId":page,"snapshotId":snapshot["snapshotId"],"action":action}),
        );
        let mut forged = params.clone();
        forged["browserApproval"] = observe["browserApproval"].clone();
        assert!(
            browser_callback(
                &case.host,
                "project",
                "g",
                Some("lease"),
                CALL,
                &forged,
                || true
            )
            .await
            .is_err()
        );
        let approved = case.prepare(params).await;
        assert_eq!(case.dispatch(&approved, "").await["success"], true);
        let capture = case
            .prepare(call("capture", json!({"pageId":page,"scope":"viewport"})))
            .await;
        assert_ne!(
            capture["browserApproval"]["plan"]["preparedActionId"],
            approved["browserApproval"]["plan"]["preparedActionId"]
        );
    }
}

#[tokio::test(start_paused = true)]
async fn uncertain_dispatch_revokes_without_fallback_or_replay() {
    for fault in [
        "redirect", "wrong", "early", "drop", "timeout", "dual", "takeover", "stale",
    ] {
        let mut case = Case::new();
        let request = case
            .prepare(call(
                "navigate",
                json!({"pageId":case.page.page,"url":"https://example.org/"}),
            ))
            .await;
        let result = case.dispatch(&request, fault).await;
        assert_eq!(
            result,
            json!({"success":false,"contentItems":[],"structuredContent":{"code":"outcome_unknown","dispatch":"unknown"}}),
            "{fault}"
        );
        let _: areal_protocol::DynamicToolResponse = serde_json::from_value(result).unwrap();
        assert_eq!(case.page.epoch.get(), 2);
        assert_eq!(case.page.document.get(), 1);
        assert!(case.page.lease.borrow().is_none() && case.page.plan.borrow().is_none());
        assert!(
            browser_callback(
                &case.host,
                "project",
                "g",
                Some("lease"),
                CALL,
                &request,
                || true
            )
            .await
            .is_err()
        );
        assert!(case.rx.try_recv().is_err());
    }
}

#[tokio::test]
async fn aborted_callback_revokes_inflight_lease() {
    let mut case = Case::new();
    let request = case
        .prepare(call(
            "navigate",
            json!({"pageId":case.page.page,"url":"https://example.org/"}),
        ))
        .await;
    {
        let mut rpc = Box::pin(browser_callback(
            &case.host,
            "project",
            "g",
            Some("lease"),
            CALL,
            &request,
            || true,
        ));
        assert!(futures_util::poll!(rpc.as_mut()).is_pending());
        assert_eq!(
            case.rx.recv().await.unwrap()["params"]["callId"],
            request["callId"]
        );
    }
    assert_eq!(case.page.epoch.get(), 2);
    assert!(case.page.lease.borrow().is_none());
}

impl Router {
    pub(in crate::server) fn test_native_view(&self) -> mpsc::Receiver<Value> {
        let (tx, rx) = mpsc::channel(2);
        self.test_write_ready.set(true);
        register(self, &tx);
        rx
    }
}

#[test]
fn same_control_connection_upgrades_only_its_own_view_generation() {
    let case = Case::new();
    let router = &case.host.browsers().router;
    let register = |parent, view| {
        let params = json!({
            "expectedGeneration":"host","parentConnectionId":parent,"viewGen":view,
            "origin":"https://example.org","captureGranted":true,"projectId":"project"
        });
        let request = crate::wire::Request {
            version: 1,
            id: "upgrade".into(),
            method: "browser.native.register".into(),
            params,
        };
        router.local("host", "native", &case.tx, &request)
    };
    router.parent("other");
    assert!(register("other", 2).is_err());
    assert!(register("parent", 1).is_err());
    assert!(case.page.alive());
    register("parent", 2).unwrap();
    assert!(case.page.revoked.get() && case.page.lease.borrow().is_none());
    assert_eq!(router.views.borrow()["native"].generation, 2);
    assert!(!router.views.borrow()["native"].alive());
    assert!(
        local(
            router,
            &case.tx,
            "browser.native.focusChanged",
            json!({"focused":true})
        )
        .is_err()
    );
    assert!(register("parent", 2).is_err());
}

#[tokio::test]
async fn unbound_native_callback_never_selects_chromium() {
    let case = Case::new();
    let error = browser_callback(
        &case.host,
        "project",
        "next",
        Some("lease"),
        CALL,
        &call("describe", json!({})),
        || true,
    )
    .await
    .unwrap_err();
    assert_eq!(error.to_string(), "CAPABILITY_UNAVAILABLE");
}

#[tokio::test]
async fn focus_loss_detaches_chat_but_never_reactivates_the_old_tool() {
    let case = Case::new();
    let host = Rc::new(case.host);
    let router = &host.browsers().router;
    local(
        router,
        &case.tx,
        "browser.native.focusChanged",
        json!({"focused":false}),
    )
    .unwrap();
    let provider = router
        .choose("project", "g", Some("thread"), "parent")
        .unwrap();
    assert!(matches!(provider, NativeWebView(_)));
    assert!(
        host.schedules
            .connections
            .frontend_browser_lease(&host, &provider, "project")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        host.browsers()
            .check_provider("project", &provider)
            .is_err()
    );
    assert!(case.page.lease.borrow().is_none());
}

mod nsh;
