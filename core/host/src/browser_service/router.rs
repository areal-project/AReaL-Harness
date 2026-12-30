//! 路由身份来自连接和 Core 回执。每个原生视图只允许绑定一个线程。
use super::*;
use crate::domains::nsh_browser::{Channel, View};
use areal_protocol::host as protocol;
use std::{cell::Cell, collections::BTreeSet};
use tokio::sync::mpsc;

pub(super) enum Transport {
    V1(mpsc::Sender<Value>),
    Nsh {
        channel: Rc<Channel>,
        view: Rc<View>,
        acquire: tokio::sync::Mutex<()>,
    },
}

type Key = (String, String, String);

#[derive(Clone)]
pub(in crate::server) enum BrowserProvider {
    HostChromium,
    DisabledForExternalMcp,
    NativeWebView(Rc<NativePage>),
}

#[derive(Default)]
pub(in crate::server) struct Router {
    mode: OnceCell<Option<protocol::BrowserProviderMode>>,
    channels: RefCell<BTreeMap<String, (String, Rc<Channel>)>>,
    parents: RefCell<BTreeMap<String, u64>>,
    views: RefCell<BTreeMap<String, Rc<NativePage>>>,
    bindings: RefCell<BTreeMap<Key, BrowserProvider>>,
    pending: Rc<RefCell<BTreeSet<Key>>>,
    #[cfg(test)]
    pub test_write_ready: Cell<bool>,
}

pub(in crate::server) struct NativePage {
    pub(super) connection: String,
    parent: String,
    pub(super) project: String,
    pub(super) generation: u64,
    pub(super) capture: bool,
    pub(super) transport: Transport,
    focused: Cell<bool>,
    reserved: Cell<bool>,
    pub(super) revoked: Cell<bool>,
    pub(super) lease: RefCell<Option<String>>,
    pub(super) page: String,
    pub(super) origin: RefCell<String>,
    pub(super) epoch: Cell<u64>,
    pub(super) document: Cell<u64>,
    pub(super) plan: RefCell<Option<String>>,
    pub(super) snapshot: RefCell<Option<Value>>,
    pub(super) inflight: RefCell<Option<(String, mpsc::Sender<Value>)>>,
}

impl NativePage {
    pub fn revoke(&self) {
        if !self.revoked.replace(true) {
            self.epoch.set(self.epoch.get() + 1);
            self.plan.take();
            self.snapshot.take();
            self.lease.take();
            self.inflight.take();
        }
    }

    pub(in crate::server) fn alive(&self) -> bool {
        !self.revoked.get()
            && match &self.transport {
                Transport::V1(tx) => self.focused.get() && !tx.is_closed(),
                Transport::Nsh { channel, .. } => channel.live(),
            }
    }
    fn enabled(&self, router: &Router) -> bool {
        matches!(self.transport, Transport::Nsh { .. }) || router.write_ready()
    }
}

pub(in crate::server) struct PendingPageBind {
    pending: Rc<RefCell<BTreeSet<Key>>>,
    key: Key,
    pub provider: BrowserProvider,
}

impl Drop for PendingPageBind {
    fn drop(&mut self) {
        self.pending.borrow_mut().remove(&self.key);
        if let BrowserProvider::NativeWebView(page) = &self.provider {
            page.reserved.set(false);
        }
    }
}

impl PendingPageBind {
    // Core 已提交，视图失效只能撤销工具权限，不能丢失创建回执或改换后端。
    pub fn commit(self, router: &Router, thread: &str, lease: Option<&str>) {
        let key = (self.key.0.clone(), self.key.1.clone(), thread.into());
        router.bindings.borrow_mut().entry(key).or_insert_with(|| {
            if let BrowserProvider::NativeWebView(page) = &self.provider {
                if page.alive()
                    && page.enabled(router)
                    && let Some(lease) = lease
                {
                    page.lease.replace(Some(lease.into()));
                } else {
                    page.revoke();
                }
            }
            self.provider.clone()
        });
    }
}

impl Router {
    fn configured(path: &std::path::Path) -> Option<protocol::BrowserProviderMode> {
        match provider::private(path) {
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                Some(protocol::BrowserProviderMode::Value1)
            }
            value => value
                .ok()
                .and_then(|v| serde_json::from_value::<protocol::BrowserProviderConfig>(v).ok())
                .map(|c| c.browser_provider_mode),
        }
    }

    pub(super) fn configure(&self, path: &std::path::Path) {
        let mode = Self::configured(path);
        if mode.is_none() {
            eprintln!("Invalid browser-provider.json, built-in browser tools disabled");
        }
        let _ = self.mode.set(mode);
    }

    pub fn effective(&self, host: &Host) -> Value {
        use protocol::BrowserProviderMode::*;
        let configured = Self::configured(&host.home.join("host/browser-provider.json"));
        // 本代的路由冻结在启动时，磁盘更新只影响下次启动。
        let active = self.mode.get().cloned().unwrap_or(Some(Value1));
        let reason = match active {
            Some(Value1) => "autoResolved",
            Some(Value2) => "pinnedHostChromium",
            Some(Value3) => "disabledByConfig",
            None => "invalidConfig",
        };
        json!({"configuredMode":configured,"effectiveMode":if self.disabled() {"disabled"} else {"hostChromium"},
            "reason":reason,"restartRequiredToApply":json!(active) != json!(configured)})
    }

    pub fn disabled(&self) -> bool {
        matches!(
            self.mode.get(),
            Some(None | Some(protocol::BrowserProviderMode::Value3))
        )
    }

    fn write_ready(&self) -> bool {
        #[cfg(test)]
        {
            self.test_write_ready.get()
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    pub fn parent(&self, id: &str) {
        self.parents.borrow_mut().insert(id.into(), 0);
    }

    pub fn channel(&self, connection: &str, parent: &str) -> Rc<Channel> {
        let mut channels = self.channels.borrow_mut();
        let (_, channel) = channels
            .entry(connection.into())
            .or_insert_with(|| (parent.into(), Channel::new(connection)));
        channel.clone()
    }
    pub fn offers_nsh(&self, connection: &str) -> bool {
        !self.disabled()
            && !matches!(
                self.mode.get(),
                Some(Some(protocol::BrowserProviderMode::Value2))
            )
            && self
                .channels
                .borrow()
                .get(connection)
                .is_some_and(|(_, c)| c.live())
    }

    pub fn disconnect(&self, id: &str) {
        self.channels.borrow_mut().retain(|ws, (parent, c)| {
            if ws == id || parent == id {
                c.close();
                false
            } else {
                true
            }
        });
        self.parents.borrow_mut().remove(id);
        self.views.borrow_mut().retain(|_, p| {
            if p.connection == id || p.parent == id {
                p.revoke();
                false
            } else {
                true
            }
        });
    }

    pub fn revoke_lease(&self, lease: &str) {
        for provider in self.bindings.borrow().values() {
            if let BrowserProvider::NativeWebView(page) = provider
                && page.lease.borrow().as_deref() == Some(lease)
            {
                page.revoke();
            }
        }
        for page in self.views.borrow().values() {
            if page.lease.borrow().as_deref() == Some(lease) {
                page.revoke();
            }
        }
    }

    pub fn current_exec(&self, connection: &str, event: &Value) -> bool {
        self.views.borrow().get(connection).is_some_and(|p| {
            p.alive()
                && p.inflight
                    .borrow()
                    .as_ref()
                    .is_some_and(|(id, _)| event["params"]["execId"] == *id)
        })
    }

    // 仅由 control.sock 在同 UID、令牌及能力协商通过后调用。
    pub fn local(
        &self,
        generation: &str,
        connection: &str,
        events: &mpsc::Sender<Value>,
        request: &crate::wire::Request,
    ) -> Result<Value> {
        let p = &request.params;
        ensure!(p["expectedGeneration"] == generation, "STALE_GENERATION");
        let parent = id(&p["parentConnectionId"])?;
        let view = p["viewGen"]
            .as_u64()
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            .context("INVALID_PARAMS")?;
        let mut parents = self.parents.borrow_mut();
        let last = parents.get_mut(parent).context("FORBIDDEN")?;
        let mut views = self.views.borrow_mut();
        if request.method == "browser.native.register" {
            let r: protocol::LocalBrowserNativeRegisterRequestFieldParams =
                serde_json::from_value(p.clone())?;
            ensure!(
                view > *last && views.get(connection).is_none_or(|old| old.parent == parent),
                "STALE_GENERATION"
            );
            id(&p["projectId"])?;
            ensure!(
                super::control::target(&r.origin)?
                    .origin()
                    .ascii_serialization()
                    == r.origin,
                "INVALID_PARAMS"
            );
            views.retain(|_, page| {
                if page.parent == parent {
                    page.revoke();
                    false
                } else {
                    true
                }
            });
            *last = view;
            views.insert(
                connection.into(),
                Rc::new(NativePage {
                    connection: connection.into(),
                    parent: parent.into(),
                    project: r.project_id,
                    generation: view,
                    capture: r.capture_granted,
                    transport: Transport::V1(events.clone()),
                    focused: Cell::new(false),
                    reserved: Cell::new(false),
                    revoked: Cell::new(false),
                    lease: RefCell::default(),
                    page: uuid(),
                    origin: RefCell::new(r.origin),
                    epoch: Cell::new(1),
                    document: Cell::new(1),
                    plan: RefCell::default(),
                    snapshot: RefCell::default(),
                    inflight: RefCell::default(),
                }),
            );
        } else {
            let page = views.get(connection).context("FORBIDDEN")?;
            ensure!(
                page.parent == parent && page.generation == view && !page.revoked.get(),
                "STALE_GENERATION"
            );
            match request.method.as_str() {
                "browser.native.focusChanged" => {
                    let r: protocol::LocalBrowserNativeFocusChangedRequestFieldParams =
                        serde_json::from_value(p.clone())?;
                    page.focused.set(r.focused);
                    if !r.focused {
                        page.revoke();
                    }
                }
                "browser.native.result" => {
                    let _: protocol::LocalBrowserNativeResultRequestFieldParams =
                        serde_json::from_value(p.clone())?;
                    let flight = page.inflight.borrow();
                    let (exec, tx) = flight.as_ref().context("STALE_EPOCH")?;
                    ensure!(p["execId"] == *exec, "STALE_EPOCH");
                    tx.try_send(p.clone())
                        .map_err(|_| anyhow::anyhow!("STALE_EPOCH"))?;
                }
                _ => anyhow::bail!("FORBIDDEN"),
            }
        }
        Ok(json!({"nativeWebViewWriteReady":self.write_ready()}))
    }

    pub fn bound(&self, project: &str, generation: &str, thread: &str) -> Option<BrowserProvider> {
        if self.disabled() {
            return Some(BrowserProvider::DisabledForExternalMcp);
        }
        self.bindings
            .borrow()
            .get(&(project.into(), generation.into(), thread.into()))
            .cloned()
    }

    pub fn choose(
        &self,
        project: &str,
        generation: &str,
        thread: Option<&str>,
        connection: &str,
    ) -> Result<BrowserProvider> {
        use BrowserProvider::*;
        if self.disabled() {
            return Ok(DisabledForExternalMcp);
        }
        if let Some(provider) = thread.and_then(|t| self.bound(project, generation, t)) {
            if let NativeWebView(page) = &provider
                && page.alive()
            {
                ensure!(
                    page.enabled(self)
                        && (matches!(page.transport, Transport::Nsh { .. })
                            || page.parent == connection),
                    "STALE_EPOCH"
                );
            }
            return Ok(provider);
        }
        if self.offers_nsh(connection) {
            let channel = self.channels.borrow()[connection].1.clone();
            let view = Rc::new(View::default());
            let page = uuid();
            channel
                .views
                .borrow_mut()
                .insert(page.clone(), Rc::downgrade(&view));
            return Ok(NativeWebView(Rc::new(NativePage {
                connection: connection.into(),
                parent: connection.into(),
                project: project.into(),
                page,
                transport: Transport::Nsh {
                    channel,
                    view,
                    acquire: Default::default(),
                },
                generation: 0,
                capture: false,
                focused: Cell::new(false),
                reserved: Cell::new(false),
                revoked: Cell::new(false),
                lease: Default::default(),
                origin: Default::default(),
                epoch: Default::default(),
                document: Default::default(),
                plan: Default::default(),
                snapshot: Default::default(),
                inflight: Default::default(),
            })));
        }
        if self.write_ready()
            && !matches!(
                self.mode.get(),
                Some(Some(protocol::BrowserProviderMode::Value2))
            )
            && let Some(page) = self
                .views
                .borrow()
                .values()
                .find(|p| p.project == project && p.parent == connection && p.alive())
        {
            ensure!(
                !page.reserved.get() && page.lease.borrow().is_none(),
                "CONTROL_BUSY"
            );
            return Ok(NativeWebView(page.clone()));
        }
        Ok(HostChromium)
    }

    pub fn pending(
        &self,
        project: &str,
        generation: &str,
        request: &str,
        provider: BrowserProvider,
    ) -> Result<PendingPageBind> {
        if let BrowserProvider::NativeWebView(page) = &provider {
            ensure!(
                page.enabled(self)
                    && page.alive()
                    && page.project == project
                    && !page.reserved.get()
                    && page.lease.borrow().is_none(),
                "CONTROL_BUSY"
            );
        }
        let key = (project.into(), generation.into(), request.into());
        ensure!(
            self.pending.borrow_mut().insert(key.clone()),
            "CONTROL_BUSY"
        );
        if let BrowserProvider::NativeWebView(page) = &provider {
            page.reserved.set(true);
        }
        Ok(PendingPageBind {
            pending: self.pending.clone(),
            key,
            provider,
        })
    }

    pub fn pending_turn(
        &self,
        project: &str,
        generation: &str,
        thread: &str,
        provider: &BrowserProvider,
        lease: &str,
    ) -> Result<Option<PendingPageBind>> {
        use BrowserProvider::*;
        if let Some(old) = self.bound(project, generation, thread) {
            match (&old, provider) {
                (HostChromium, HostChromium) => return Ok(None),
                (NativeWebView(a), NativeWebView(b))
                    if Rc::ptr_eq(a, b)
                        && a.alive()
                        && a.lease.borrow().as_deref() == Some(lease) =>
                {
                    return Ok(None);
                }
                _ => anyhow::bail!("STALE_EPOCH"),
            }
        }
        // 同一线程的并发首轮只能预留一个候选，和创建请求的 UUID 分开。
        self.pending(
            project,
            generation,
            &format!("thread:{thread}"),
            provider.clone(),
        )
        .map(Some)
    }
}

impl BrowserService {
    pub fn check_provider(&self, project: &str, provider: &BrowserProvider) -> Result<()> {
        match provider {
            BrowserProvider::NativeWebView(p) => ensure!(
                p.enabled(&self.router) && p.project == project && p.alive(),
                "STALE_EPOCH"
            ),
            BrowserProvider::HostChromium => {
                ensure!(self.owns(project), "PROVIDER_LOST");
                self.deployment()?.current()?;
            }
            BrowserProvider::DisabledForExternalMcp => anyhow::bail!("PROVIDER_DISABLED_BY_USER"),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
