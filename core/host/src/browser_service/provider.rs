//! 隔离候选部署的监督端契约。Host 不接收客户端提供的可执行文件、端点或 profile。
use super::*;
use std::{
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use tokio::{io::BufReader, net::UnixStream};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::server) struct Deployment {
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub projects: BTreeMap<String, PathBuf>,
    #[serde(skip)]
    pub candidate: bool,
    #[serde(skip)]
    pub(super) bundled: Option<super::bundled::Bundled>,
    pub generation: Uuid,
    #[serde(default)]
    pub principal: String,
    #[serde(skip)]
    root: PathBuf,
    #[serde(skip)]
    socket: (u64, u64),
}
pub(super) fn private(path: &Path) -> Result<Value> {
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    ensure!(
        m.is_file()
            && m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o077 == 0
            && m.len() <= 16384,
        "FORBIDDEN"
    );
    Ok(serde_json::from_reader(f)?)
}
fn identity(path: &Path) -> Result<(u64, u64)> {
    let m = path.symlink_metadata()?;
    ensure!(
        m.file_type().is_socket() && m.uid() == unsafe { libc::geteuid() },
        "PROVIDER_LOST"
    );
    Ok((m.dev(), m.ino()))
}
fn desktop_grant() -> Value {
    json!({"view":true,"browse":true,"capture":true,"manage":true})
}
// 远端主体为 Noise 认证的 base58 PeerId，不含连字符。配对设备还须有本代本项目的独立像素授权。
fn bundled_grant(
    principal: &str,
    stored: bool,
    required: &Permissions,
    permits: impl Fn(&str, &str) -> bool,
    policy: impl FnOnce() -> Result<Value>,
) -> Result<Value> {
    if principal == "local-desktop" && !stored {
        return Ok(desktop_grant());
    }
    // Unix 本机票据共用主体，不能因安装外置运行时就推断为桌面授权。
    if principal == "local-desktop" {
        let grant = policy()?;
        ensure!(
            grant["view"] == true
                && grant["browse"] == true
                && (!required.contains(&Permission::Capture) || grant["capture"] == true)
                && (!required.contains(&Permission::Manage) || grant["manage"] == true),
            "FORBIDDEN"
        );
        return Ok(grant);
    }
    let device = principal.strip_prefix("browser-").context("FORBIDDEN")?;
    ensure!(
        Uuid::parse_str(device).is_ok_and(|id| id.to_string() == device)
            && permits(device, "observe")
            && permits(device, "submit")
            && !required.contains(&Permission::LocalHuman),
        "FORBIDDEN"
    );
    let grant = policy()?;
    ensure!(
        grant["view"] == true
            && grant["browse"] == true
            && (!required.contains(&Permission::Capture) || grant["capture"] == true)
            && (!required.contains(&Permission::Manage)
                || (grant["manage"] == true && permits(device, "manage"))),
        "FORBIDDEN"
    );
    Ok(grant)
}

impl Deployment {
    pub(super) fn overridden(host: &Host) -> Result<bool> {
        let root = host.home.join("host");
        Ok(
            runtime_store::exists(&root.join("browser-deployment.json"))?
                || (cfg!(debug_assertions)
                    && runtime_store::exists(&root.join("browser-candidate.json"))?),
        )
    }
    pub(super) fn load(
        host: &Host,
        stored: impl FnOnce() -> Result<Option<runtime_store::Lease>>,
    ) -> Result<Option<Self>> {
        let root = host.home.join("host");
        let production = root.join("browser-deployment.json");
        let candidate = !runtime_store::exists(&production)?;
        if !Self::overridden(host)? {
            let sibling = bundled::sibling(&std::env::current_exe()?.canonicalize()?)?;
            let (bundle, lease) = if let Some(bundle) = sibling {
                (bundle, None)
            } else if let Some(lease) = stored()? {
                (lease.bundle.clone(), Some(lease))
            } else {
                return Ok(None);
            };
            host.browsers()
                .lifecycle
                .status
                .send_modify(|s| s.phase = lifecycle::Phase::Starting);
            let (provider, root, generation) = bundled::Bundled::launch(host, bundle, lease)?;
            return Ok(Some(Self {
                candidate: false,
                project_id: String::new(),
                principal: String::new(),
                projects: Default::default(),
                generation,
                socket: identity(&root.join("browser-provider.sock"))?,
                root,
                bundled: Some(provider),
            }));
        }
        ensure!(!candidate || cfg!(debug_assertions), "FORBIDDEN");
        let mut result: Self = serde_json::from_value(private(&if candidate {
            root.join("browser-candidate.json")
        } else {
            production
        })?)?;
        result.candidate = candidate;
        if candidate {
            ensure!(
                !result.principal.is_empty()
                    && !result.project_id.is_empty()
                    && result.projects.is_empty(),
                "FORBIDDEN"
            );
        } else {
            ensure!(
                !result.projects.is_empty()
                    && result
                        .projects
                        .values()
                        .all(|p| p.is_absolute() && p.canonicalize().as_ref().ok() == Some(p)),
                "FORBIDDEN"
            );
        }
        result.socket = identity(&root.join("browser-provider.sock"))?;
        result.root = root;
        Ok(Some(result))
    }
    pub fn current(&self) -> Result<()> {
        ensure!(
            identity(&self.root.join("browser-provider.sock")).ok() == Some(self.socket),
            "PROVIDER_LOST"
        );
        Ok(())
    }
    pub async fn alive(&self) -> Result<()> {
        self.current()?;
        let stream = tokio::time::timeout(
            Duration::from_secs(1),
            UnixStream::connect(self.root.join("browser-provider.sock")),
        )
        .await??;
        ensure!(
            stream.peer_cred()?.uid() == unsafe { libc::geteuid() },
            "PROVIDER_LOST"
        );
        self.current()
    }
    pub fn permit(
        &self,
        host: &Host,
        principal: &str,
        authority: &Authority,
        project: &str,
        target: &Value,
        required: &Permissions,
    ) -> Result<Value> {
        let grant = self.receipt_grant(host, principal, authority, project, target, required)?;
        ensure!(
            host.slots
                .borrow()
                .get(project)
                .is_some_and(|s| s.state == "ready"
                    && s.service
                        .as_ref()
                        .is_some_and(|s| target["serviceGeneration"] == s.identity.generation)),
            "STALE_GENERATION"
        );
        if target.get("threadId").is_some() {
            ensure!(
                host.browsers()
                    .profile(project)
                    .exclusive
                    .try_lock()
                    .is_ok(),
                "CONTROL_BUSY"
            );
        }
        self.current()?;
        Ok(grant)
    }
    pub fn receipt_grant(
        &self,
        host: &Host,
        principal: &str,
        authority: &Authority,
        project: &str,
        target: &Value,
        required: &Permissions,
    ) -> Result<Value> {
        ensure!(
            !(required.contains(&Permission::DesktopInput)
                || required.contains(&Permission::InteractiveCapture))
                || authority.interactive(host, principal),
            "FORBIDDEN"
        );
        if !self.candidate {
            let slots = host.slots.borrow();
            let slot = slots.get(project).context("FORBIDDEN")?;
            if let Some(provider) = &self.bundled {
                ensure!(
                    slot.service
                        .as_ref()
                        .is_some_and(|s| s.identity.generation == target["serviceGeneration"]),
                    "FORBIDDEN"
                );
                let grant = bundled_grant(
                    principal,
                    provider.stored(),
                    required,
                    |device, scope| host.loopback.browser_permits(device, scope),
                    || {
                        // 外置运行时仅在本代桌面票据下沿用内置浏览器授权。显式项目策略仍优先。
                        let desktop = principal == "local-desktop"
                            && authority.device.is_none()
                            && authority.remote.is_none()
                            && authority
                                .desktop
                                .as_ref()
                                .is_some_and(|ticket| ticket.current(host));
                        let path = host.home.join("host/browser-permissions.json");
                        if desktop && !runtime_store::exists(&path)? {
                            return Ok(desktop_grant());
                        }
                        let policy = private(&path).map_err(|_| anyhow::anyhow!("FORBIDDEN"))?;
                        let projects = policy["projects"].as_object().context("FORBIDDEN")?;
                        if desktop
                            && projects.get(project).is_none_or(|p| {
                                p.as_object()
                                    .is_some_and(|entries| !entries.contains_key(principal))
                            })
                        {
                            return Ok(desktop_grant());
                        }
                        let entry = &policy["projects"][project][principal];
                        ensure!(
                            policy["hostGeneration"] == host.identity.generation
                                && entry["workspace"] == json!(slot.registration.workspace)
                                && entry["serviceGeneration"] == target["serviceGeneration"],
                            "FORBIDDEN"
                        );
                        Ok(entry.clone())
                    },
                )?;
                provider.bind(project, &slot.registration.workspace)?;
                return Ok(grant);
            }
            let workspace = self.projects.get(project).context("FORBIDDEN")?;
            ensure!(
                slot.registration.workspace == *workspace
                    && slot
                        .service
                        .as_ref()
                        .is_some_and(|s| s.identity.generation == target["serviceGeneration"]),
                "STALE_GENERATION"
            );
            let policy = private(&self.root.join("browser-permissions.json"))
                .map_err(|_| anyhow::anyhow!("FORBIDDEN"))?;
            let grant = &policy["projects"][project][principal];
            ensure!(
                policy["providerGeneration"] == self.generation.to_string()
                    && grant["view"] == true
                    && (!required.contains(&Permission::Browse) || grant["browse"] == true)
                    && (!required.contains(&Permission::Capture) || grant["capture"] == true)
                    && (!required.contains(&Permission::Manage) || grant["manage"] == true),
                "FORBIDDEN"
            );
            return Ok(grant.clone());
        }
        ensure!(
            principal == self.principal && project == self.project_id,
            "FORBIDDEN"
        );
        let grant = private(&self.root.join("browser-grant.json"))
            .map_err(|_| anyhow::anyhow!("FORBIDDEN"))?;
        ensure!(
            grant["principal"] == principal
                && grant["hostGeneration"] == host.identity.generation
                && grant["providerGeneration"] == self.generation.to_string()
                && grant["target"] == *target
                && grant["view"] == true
                && (!required.contains(&Permission::Capture) || grant["capture"] == true)
                && (!required.contains(&Permission::Browse) || grant["browse"] == true)
                && (!required.contains(&Permission::Manage) || grant["manage"] == true),
            "FORBIDDEN"
        );
        Ok(grant)
    }
    pub async fn request_checked(
        &self,
        method: &str,
        fence: &Value,
        params: &Value,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        self.exchange(method, fence, params, &authorize, &authorize)
            .await
    }
    pub(super) async fn exchange(
        &self,
        method: &str,
        fence: &Value,
        params: &Value,
        before_send: impl Fn() -> Result<()>,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        let exchange = async {
            let mut stream = UnixStream::connect(self.root.join("browser-provider.sock")).await?;
            self.current()?;
            ensure!(
                stream.peer_cred()?.uid() == unsafe { libc::geteuid() },
                "PROVIDER_LOST"
            );
            // 连接监督端可能挂起，实际写入前重查本次授权。
            before_send()?;
            let request = uuid();
            let mut message = json!({"id":request,"method":method,"fence":fence,"params":params,"generation":self.generation});
            if let Some(provider) = &self.bundled {
                provider.scope(&mut message, fence)?;
            }
            crate::wire::write(&mut stream, &message).await?;
            authorize()?;
            let limit = if method == "frame" && params["codec"] == "hybrid" {
                12 * 1024 * 1024
            } else {
                crate::wire::MAX_FRAME
            };
            let reply = crate::wire::read_buffered_limit(
                &mut BufReader::new(stream),
                &mut Vec::new(),
                limit,
            )
            .await?
            .context("PROVIDER_LOST")?;
            self.current()?;
            authorize()?;
            ensure!(
                reply["id"] == request
                    && reply["generation"] == self.generation.to_string()
                    && reply["fence"] == *fence
                    && reply["result"].is_object(),
                "PROVIDER_LOST"
            );
            Ok::<_, anyhow::Error>(reply["result"].clone())
        };
        tokio::time::timeout(
            Duration::from_secs(if method == "browser.session.open" {
                30
            } else {
                10
            }),
            exchange,
        )
        .await
        .map_err(|_| anyhow::anyhow!("PROVIDER_LOST"))?
        .map_err(|_| anyhow::anyhow!("PROVIDER_LOST"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn browser_bundled_grant_is_live_and_explicit() {
        let device = Uuid::new_v4().to_string();
        let paired = format!("browser-{device}");
        let pixels = permissions("browser.session.subscribe", "", true);
        let allow = || Ok(json!({"view":true,"browse":true,"capture":true}));
        assert!(
            bundled_grant(
                "local-desktop",
                true,
                &pixels,
                |_, _| false,
                || Ok(Value::Null)
            )
            .is_err()
        );
        assert!(bundled_grant("cli", true, &pixels, |_, _| true, allow).is_err());
        assert!(
            bundled_grant(
                "local-desktop",
                false,
                &pixels,
                |_, _| false,
                || unreachable!()
            )
            .is_ok()
        );
        assert!(bundled_grant(&paired, true, &pixels, |d, _| d == device, allow).is_ok());
        assert!(bundled_grant("12D3KooWRemote", true, &pixels, |_, _| true, allow).is_err());
        assert!(bundled_grant(&paired, true, &pixels, |_, _| false, allow).is_err());
        assert!(bundled_grant(&paired, true, &pixels, |_, s| s == "observe", allow).is_err());
        assert!(bundled_grant(&paired, true, &pixels, |_, _| true, || Ok(Value::Null)).is_err());
        assert!(
            bundled_grant(
                &paired,
                true,
                &pixels,
                |_, _| true,
                || Ok(json!({"view":true,"browse":true}))
            )
            .is_err()
        );
        assert!(
            bundled_grant(
                &paired,
                true,
                &permissions("browser.profile.command", "devtools", false),
                |_, _| true,
                allow
            )
            .is_err()
        );
    }

    fn candidate(dir: &Path) -> BrowserService {
        let service = BrowserService::default();
        let deployment = Deployment {
            projects: Default::default(),
            candidate: true,
            bundled: None,
            project_id: "project".into(),
            generation: Uuid::new_v4(),
            principal: "owner".into(),
            root: dir.into(),
            socket: identity(&dir.join("browser-provider.sock")).unwrap(),
        };
        assert!(service.deployment.set(deployment).is_ok());
        service
    }
    fn page(service: &BrowserService) -> Rc<Page> {
        service.reserve("owner","project","lease".into(),Authority::default(),&json!({"target":{"projectId":"project","serviceGeneration":"generation","threadId":"thread"},"viewport":{"width":16,"height":16,"scale":1}})).unwrap()
    }
    #[test]
    fn browser_provider_rotation_does_not_rebind_existing_generation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("browser-provider.sock");
        let _old = UnixListener::bind(&path).unwrap();
        let service = candidate(dir.path());
        assert!(service.deployment().unwrap().current().is_ok());
        std::fs::remove_file(&path).unwrap();
        let _new = UnixListener::bind(&path).unwrap();
        assert!(service.deployment().unwrap().current().is_err());
    }
    #[test]
    fn browser_fences_identity_and_never_confirms_uncertain_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let _socket = UnixListener::bind(dir.path().join("browser-provider.sock")).unwrap();
        let service = candidate(dir.path());
        let page = page(&service);
        let fence = page.snapshot()["fence"].clone();
        let key = &fence["page"];
        assert!(service.lookup(key, "other", "project").is_err());
        assert!(service.lookup(key, "owner", "other").is_err());
        let mut forged = key.clone();
        forged["providerGeneration"] = json!(uuid());
        assert_eq!(
            service
                .lookup(&forged, "owner", "project")
                .err()
                .unwrap()
                .to_string(),
            "STALE_GENERATION"
        );
        page.plan.replace(Some("approved".into()));
        page.begin("browser.control.take");
        assert_eq!(
            page.validate(&fence).unwrap_err().to_string(),
            "STALE_EPOCH"
        );
        assert!(page.plan.borrow().is_none());
        page.begin("browser.close");
        page.fail();
        assert_eq!(page.snapshot()["cleanupConfirmed"], false);
    }
    #[test]
    fn browser_subscriptions_are_connection_scoped_and_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let _socket = UnixListener::bind(dir.path().join("browser-provider.sock")).unwrap();
        let service = candidate(dir.path());
        let page = page(&service);
        let a = service.connect("loopback", true, vec![]);
        let b = service.connect("unix", false, vec![]);
        let request = json!({"frames":true});
        assert!(
            b.subscriptions
                .borrow_mut()
                .open(page.clone(), &request, b.frames)
                .is_err()
        );
        let open = || {
            a.subscriptions
                .borrow_mut()
                .open(page.clone(), &request, a.frames)
        };
        assert!(a.subscriptions.borrow().is_empty());
        let first = open().unwrap();
        assert!(!a.subscriptions.borrow().is_empty());
        assert!(b.subscriptions.borrow().is_empty());
        assert_eq!(first["stream"]["maxFps"], 5);
        let second = open().unwrap();
        assert!(open().is_err());
        let id = first["subscriptionId"].as_str().unwrap();
        assert!(!b.subscriptions.borrow_mut().close("project", id).unwrap());
        assert!(a.subscriptions.borrow_mut().close("project", id).unwrap());
        assert!(!a.subscriptions.borrow().is_empty());
        let replacement = open().unwrap();
        assert!(
            a.subscriptions
                .borrow_mut()
                .close("project", second["subscriptionId"].as_str().unwrap())
                .unwrap()
        );
        assert!(!a.subscriptions.borrow().is_empty());
        assert!(
            a.subscriptions
                .borrow_mut()
                .close("project", replacement["subscriptionId"].as_str().unwrap())
                .unwrap()
        );
        assert!(a.subscriptions.borrow().is_empty());
        assert!(open().is_ok());
        drop(a);
        assert!(service.client("loopback").is_none());
    }
}
