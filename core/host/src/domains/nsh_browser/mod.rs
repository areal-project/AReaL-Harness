//! Connection-local provider rendezvous. Messages are transient, never journalled,
//! retried or recoverable through domain.receipt. The Core item owns execution.
use super::{DomainExecutionContext, DomainHandlerError, schema::*};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::{Rc, Weak},
    time::Duration,
};
use tokio::sync::{Mutex, mpsc, oneshot};

crate::domain_struct! { pub struct Parent {
    #[wire("connectionId")] pub connection: String,
}}
crate::domain_struct! { pub struct BrowserNode {
    #[wire("ref")] pub reference: String,
    #[wire("name")] pub name: String,
    #[wire("role")] pub role: String,
}}
crate::domain_struct! { pub struct BrowserRequest {
    #[wire("execId")] pub exec: String,
    #[wire("op")] pub op: String,
    #[wire("projectId")] pub project: String,
    #[wire("threadId")] pub thread: String,
    #[wire("serviceGen")] pub service: String,
    #[wire("pageId")] pub page: String,
    #[wire("viewGen")] pub view: u32,
    #[wire("docEpoch")] pub epoch: u32,
    #[wire("origin")] pub origin: String,
    #[wire("loopbackOnly")] pub local: bool,
    #[wire("url")] pub url: Option<String>,
    #[wire("obsNonce")] pub nonce: Option<String>,
    #[wire("kind")] pub kind: Option<String>,
    #[wire("ref")] pub reference: Option<String>,
    #[wire("value")] pub value: Option<String>,
    #[wire("textBytes")] pub budget: u32,
    #[wire("dialogPolicy")] pub dialog: String,
}}
crate::domain_struct! { pub struct Delivery {
    #[wire("request")] pub request: Option<BrowserRequest>,
}}
crate::domain_struct! { pub struct BrowserReply {
    #[wire("execId")] pub exec: String,
    #[wire("pageId")] pub page: String,
    #[wire("viewGen")] pub view: u32,
    #[wire("docEpoch")] pub epoch: u32,
    #[wire("origin")] pub origin: String,
    #[wire("phase")] pub phase: String,
    #[wire("code")] pub code: Option<String>,
    #[wire("navigationCommitted")] pub committed: bool,
    #[wire("provisionalFailure")] pub failed: bool,
    #[wire("committedDocEpoch")] pub committed_epoch: u32,
    #[wire("dialog")] pub dialog: Option<String>,
    #[wire("obsNonce")] pub nonce: Option<String>,
    #[wire("nodes")] pub nodes: Vec<BrowserNode>,
    #[wire("diagnostics")] pub diagnostics: Vec<String>,
    #[wire("png")] pub png: Option<String>,
    #[wire("captureGranted")] pub capture: bool,
}}
crate::domain_struct! { pub struct BrowserView {
    #[wire("pageId")] pub page: String,
    #[wire("viewGen")] pub view: u32,
    #[wire("docEpoch")] pub epoch: u32,
    #[wire("origin")] pub origin: String,
}}
crate::domain_struct! {pub struct Ack {
    #[wire("accepted")] pub accepted: bool,
}}
const fn rpc(
    name: &'static str,
    wire_method: &'static str,
    params_type: &'static str,
    result_type: &'static str,
) -> DomainMethodSpec {
    DomainMethodSpec {
        domain: "nsh_browser",
        name,
        wire_method,
        kind: DomainMethodKind::Query,
        target_scope: DomainTargetScope::HostScope,
        required_grant: DomainGrant::NativeOwnerOnly,
        surfaces: &[DomainSurface::NativeDesktopLoopback],
        params_type,
        result_type,
        watch_delta_type: None,
        watch_replaceable: false,
    }
}
crate::domain_struct! {pub struct CaptureGrant {
    #[wire("pageId")] pub page: String,
    #[wire("viewGen")] pub view: u32,
    #[wire("docEpoch")] pub epoch: u32,
    #[wire("origin")] pub origin: String,
    #[wire("enabled")] pub enabled: bool,
}}
pub const SPEC: DomainSpec = DomainSpec {
    domain: "nsh_browser",
    ts_const_prefix: "NSH_BROWSER",
    ts_interface_name: "NshBrowserDomain",
    types: &[
        Parent::DECL,
        BrowserNode::DECL,
        BrowserRequest::DECL,
        Delivery::DECL,
        BrowserReply::DECL,
        BrowserView::DECL,
        Ack::DECL,
        CaptureGrant::DECL,
    ],
    methods: &[
        rpc(
            "captureGrant",
            "domain.nsh_browser.captureGrant",
            "CaptureGrant",
            "Ack",
        ),
        rpc("register", "domain.nsh_browser.register", "Parent", "Ack"),
        rpc("next", "domain.nsh_browser.next", "Parent", "Delivery"),
        rpc("settle", "domain.nsh_browser.settle", "BrowserReply", "Ack"),
        rpc(
            "invalidated",
            "domain.nsh_browser.invalidated",
            "BrowserView",
            "Ack",
        ),
        rpc(
            "revokeView",
            "domain.nsh_browser.revokeView",
            "BrowserView",
            "Ack",
        ),
    ],
};

// Scope is set exclusively by the authenticated WS query lane. Local principals
// share a peer id, so never look up an endpoint by a caller-provided id.
tokio::task_local! { pub(crate) static CHANNEL: Option<Rc<Channel>>; }

#[derive(Default)]
pub(crate) struct View {
    pub id: Cell<u32>,
    pub last_id: Cell<u32>,
    pub plans: RefCell<std::collections::VecDeque<String>>,
    pub epoch: Cell<u32>,
    pub origin: RefCell<String>,
    capture_origin: RefCell<Option<String>>,
    pub busy: Cell<bool>,
    pub revision: Cell<u64>,
}
impl View {
    pub fn capture_granted(&self) -> bool {
        self.capture_origin.borrow().as_ref() == Some(&*self.origin.borrow())
    }
    pub fn clear_capture(&self) {
        self.capture_origin.take();
    }
    pub fn set_origin(&self, origin: String) {
        if *self.origin.borrow() != origin {
            self.clear_capture();
            self.origin.replace(origin);
        }
    }
    pub fn invalidate(&self) {
        self.plans.borrow_mut().clear();
        self.revision.set(self.revision.get() + 1);
    }
}
type Pending = (String, u32, oneshot::Sender<BrowserReply>);
pub(crate) struct Channel {
    connection: String,
    active: Cell<bool>,
    queue: mpsc::Sender<BrowserRequest>,
    rx: Mutex<mpsc::Receiver<BrowserRequest>>,
    pending: RefCell<BTreeMap<String, Pending>>,
    pub views: RefCell<BTreeMap<String, Weak<View>>>,
}
impl Channel {
    pub fn new(connection: &str) -> Rc<Self> {
        let (queue, rx) = mpsc::channel(32);
        Rc::new(Self {
            connection: connection.into(),
            active: Cell::new(false),
            queue,
            rx: Mutex::new(rx),
            pending: RefCell::default(),
            views: RefCell::default(),
        })
    }
    pub fn live(&self) -> bool {
        self.active.get()
    }
    pub fn close(&self) {
        self.active.set(false);
        self.pending.borrow_mut().clear();
        self.views.borrow_mut().clear();
    }
    pub async fn request(&self, cmd: BrowserRequest) -> Option<BrowserReply> {
        if !self.live() {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        let key = cmd.exec.clone();
        self.pending
            .borrow_mut()
            .insert(key.clone(), (cmd.page.clone(), cmd.view, tx));
        struct PendingGuard<'a>(&'a Channel, String);
        impl Drop for PendingGuard<'_> {
            fn drop(&mut self) {
                self.0.pending.borrow_mut().remove(&self.1);
            }
        }
        let _guard = PendingGuard(self, key);
        self.queue.try_send(cmd).ok()?;
        rx.await.ok()
    }
    pub fn release(&self, mut cmd: BrowserRequest, view: u32) {
        cmd.op = "releaseTab".into();
        cmd.view = view;
        let _ = self.queue.try_send(cmd);
    }
    async fn exchange(&self, name: &str, raw: &Value) -> Option<Value> {
        if matches!(name, "register" | "next") {
            let p: Parent = serde_json::from_value(raw.clone()).ok()?;
            if p.connection != self.connection {
                return None;
            }
            if name == "register" {
                // A replacement pump has dropped its physical tabs. Fence pending
                // work and retain only the logical per-thread routing entries.
                if self.active.replace(true) {
                    self.pending.borrow_mut().clear();
                    for view in self.views.borrow().values().filter_map(Weak::upgrade) {
                        view.invalidate();
                        view.id.set(0);
                        view.clear_capture();
                    }
                }
                return Some(json!({"accepted":true}));
            }
        }
        if !self.live() {
            return None;
        }
        let accepted = match name {
            "next" => {
                let mut rx = self.rx.try_lock().ok()?;
                let request = tokio::time::timeout(Duration::from_secs(3), async {
                    while let Some(cmd) = rx.recv().await {
                        if cmd.op == "releaseTab" || self.pending.borrow().contains_key(&cmd.exec) {
                            return Some(cmd);
                        }
                    }
                    None
                })
                .await
                .ok()
                .flatten();
                return Some(json!({"request":request}));
            }
            "settle" => {
                let reply: BrowserReply = serde_json::from_value(raw.clone()).ok()?;
                let mut pending = self.pending.borrow_mut();
                if pending.get(&reply.exec).is_some_and(|(page, view, _)| {
                    page == &reply.page && (*view == 0 || *view == reply.view)
                }) {
                    pending.remove(&reply.exec)?.2.send(reply).is_ok()
                } else {
                    false
                }
            }
            "captureGrant" => {
                let grant: CaptureGrant = serde_json::from_value(raw.clone()).ok()?;
                let view = self.views.borrow().get(&grant.page)?.upgrade()?;
                if grant.view != 0
                    && view.id.get() == grant.view
                    && view.epoch.get() == grant.epoch
                    && grant.origin == *view.origin.borrow()
                    && !view.busy.get()
                {
                    view.capture_origin
                        .replace(grant.enabled.then_some(grant.origin));
                    view.invalidate();
                    true
                } else {
                    false
                }
            }
            "revokeView" | "invalidated" => {
                let msg: BrowserView = serde_json::from_value(raw.clone()).ok()?;
                let view = self.views.borrow().get(&msg.page)?.upgrade()?;
                if msg.view == 0
                    || view.id.get() != msg.view
                    || msg.epoch < view.epoch.get()
                    || (name == "revokeView" && view.busy.get())
                {
                    false
                } else if name == "invalidated"
                    && view.epoch.get() == msg.epoch
                    && *view.origin.borrow() == msg.origin
                {
                    true
                } else {
                    view.invalidate();
                    view.epoch.set(msg.epoch);
                    view.set_origin(msg.origin);
                    if name == "revokeView" {
                        view.id.set(0);
                        view.clear_capture();
                    }
                    true
                }
            }
            _ => return None,
        };
        Some(json!({"accepted":accepted}))
    }
}
pub(super) async fn handle(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    raw: &Value,
) -> Result<Value, DomainHandlerError> {
    let denied = || DomainHandlerError::Rejected {
        code: "FORBIDDEN",
        message: "Native browser parent unavailable".into(),
    };
    if ctx.surface != DomainSurface::NativeDesktopLoopback {
        return Err(denied());
    }
    let endpoint = CHANNEL
        .try_with(Clone::clone)
        .ok()
        .flatten()
        .ok_or_else(denied)?;
    endpoint.exchange(name, raw).await.ok_or_else(denied)
}
