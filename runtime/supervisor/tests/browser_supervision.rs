#![cfg(unix)]
use areal_runtime_protocol::{ErrorCode, NetworkRequest, OutputStream, Result};
use areal_runtime_supervisor::{
    backend::{Backend, Event, Execution, ScopeAccess},
    browser_policy::*,
};
use async_trait::async_trait;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::mpsc;

struct Fixture(tempfile::TempDir);
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        for name in ["scratch", "one", "two"] {
            let dir = temp.path().join(name);
            fs::create_dir(&dir).unwrap();
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        for name in ["provider", "chromium"] {
            let path = temp.path().join(name);
            fs::write(&path, name).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
        }
        Self(temp)
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.path().canonicalize().unwrap().join(name)
    }
    fn deployment(&self) -> BrowserDeployment {
        let pin = |name: &str| PinnedBinary {
            path: self.path(name),
            sha256: Sha256::digest(name).into(),
        };
        BrowserDeployment {
            provider: pin("provider"),
            chromium: pin("chromium"),
            scratch: self.path("scratch"),
            network: NetworkRequest::Deny,
            display_session: Some(BTreeMap::from([
                ("HOME".into(), "login".into()),
                ("SSH_AUTH_SOCK".into(), "agent".into()),
                ("PROVIDER_API_KEY".into(), "private".into()),
            ])),
        }
    }
    fn owner(&self, workspace: &str) -> BrowserOwner {
        BrowserOwner {
            user: "user".into(),
            host: "host".into(),
            workspace: self.path(workspace),
            auth_domain: "domain".into(),
        }
    }
}

#[derive(Default)]
struct Provider {
    current: Mutex<Option<(Execution, mpsc::Sender<Event>)>>,
    stubborn: bool,
    missing_exit: bool,
}
impl Provider {
    fn profile(&self) -> PathBuf {
        self.current.lock().unwrap().as_ref().unwrap().0.cwd.clone()
    }
    async fn exit(&self, id: &str) {
        let (request, tx) = self.current.lock().unwrap().take().unwrap();
        assert_eq!(request.process_id, id);
        if !self.missing_exit {
            tx.send(Event::Exited {
                exit_code: Some(0),
                signal: None,
                sandbox_denied: false,
                background_descendants_signalled: false,
            })
            .await
            .unwrap();
        }
        tx.send(Event::Closed).await.unwrap();
    }
}

#[async_trait]
impl Backend for Provider {
    fn restricted_scope_isolation(&self) -> bool {
        true
    }
    fn supports_input(&self) -> bool {
        true
    }
    async fn start(&self, e: Execution) -> Result<mpsc::Receiver<Event>> {
        assert_eq!(e.scope_access, ScopeAccess::Restricted);
        assert_eq!(e.network, NetworkRequest::Deny);
        assert!(!e.detach && !e.tty && e.pipe_stdin);
        assert_eq!(e.read_roots, vec![e.cwd.clone()]);
        assert_eq!(e.write_roots, e.read_roots);
        assert_eq!(
            e.argv,
            vec![
                e.trusted_executable.as_ref().unwrap().to_str().unwrap(),
                "--chromium",
                e.builtin_executables[0].to_str().unwrap(),
                "--profile",
                e.cwd.to_str().unwrap(),
                "--headless"
            ]
        );
        assert_eq!(e.env.len(), 4);
        for key in ["HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] {
            assert_eq!(e.env[key], e.cwd.to_str().unwrap());
        }
        assert_eq!(
            e.cwd.metadata().unwrap().permissions().mode() & 0o777,
            0o700
        );
        let (tx, rx) = mpsc::channel(8);
        for bytes in [b"REA", b"DY\n"] {
            tx.send(Event::Output(OutputStream::Stdout, bytes.to_vec()))
                .await
                .unwrap();
        }
        *self.current.lock().unwrap() = Some((e, tx));
        Ok(rx)
    }
    async fn terminate(&self, id: &str) -> Result<()> {
        assert!(self.stubborn);
        self.exit(id).await;
        Ok(())
    }
    async fn close_stdin(&self, id: &str) -> Result<()> {
        if !self.stubborn {
            self.exit(id).await;
        }
        Ok(())
    }
    async fn shutdown(&self) -> Result<()> {
        panic!("must not stop siblings")
    }
}

#[tokio::test]
async fn browser_supervision_rejects_untrusted_launches_before_spawn() {
    let f = Fixture::new();
    let backend = Arc::new(Provider::default());
    symlink(f.path("provider"), f.path("alias")).unwrap();
    symlink(f.path("scratch"), f.path("shared")).unwrap();
    fs::hard_link(f.path("provider"), f.path("hardlink")).unwrap();
    assert!(
        f.deployment()
            .provider
            .verify(&f.path("scratch"), &f.path("one"))
            .is_err()
    );
    fs::remove_file(f.path("hardlink")).unwrap();
    for case in [
        "relative",
        "symlink",
        "scratch",
        "hash",
        "browser",
        "workspace",
        "display",
        "public",
    ] {
        let mut policy = f.deployment();
        match case {
            "relative" => policy.provider.path = "provider".into(),
            "symlink" => policy.provider.path = f.path("alias"),
            "scratch" => policy.scratch = f.path("shared"),
            "hash" => policy.provider.sha256 = [0; 32],
            "browser" => policy.chromium.sha256 = [0; 32],
            "workspace" => policy.scratch = f.path("one"),
            "display" => policy.display_session = None,
            "public" => {
                fs::set_permissions(&policy.scratch, fs::Permissions::from_mode(0o755)).unwrap()
            }
            _ => unreachable!(),
        }
        let err = policy
            .launch(backend.clone(), f.owner("one"), case == "display")
            .await
            .err()
            .unwrap();
        if case == "display" {
            assert_eq!(err.message, "headedUnavailable");
        } else {
            assert_eq!(err.code, ErrorCode::PermissionDenied);
        }
        assert!(backend.current.lock().unwrap().is_none());
    }
}

#[tokio::test]
async fn browser_supervision_isolates_profiles_and_awaits_graceful_or_forced_exit() {
    let f = Fixture::new();
    let a = Arc::new(Provider::default());
    let b = Arc::new(Provider {
        stubborn: true,
        ..Default::default()
    });
    let first = f
        .deployment()
        .launch(a.clone(), f.owner("one"), false)
        .await
        .unwrap();
    let second = f
        .deployment()
        .launch(b.clone(), f.owner("two"), false)
        .await
        .unwrap();
    let (one, two) = (a.profile(), b.profile());
    for name in ["Cookies", "Cache", "Downloads"] {
        fs::write(one.join(name), "private").unwrap();
        assert!(!two.join(name).exists());
    }
    let lock = one.parent().unwrap().join("owner.lock");
    assert!(
        fs::read_to_string(&lock)
            .unwrap()
            .contains(&first.generation)
    );
    assert!(fs::File::open(&lock).unwrap().try_lock().is_err());
    assert!(first.stop().await.cleanup_confirmed);
    assert!(!lock.exists() && !one.exists() && two.exists());
    assert!(second.stop().await.cleanup_confirmed);
    assert!(!two.exists());
}

#[tokio::test]
async fn browser_supervision_quarantines_missing_exit_or_replaced_generation() {
    let f = Fixture::new();
    for missing_exit in [true, false] {
        let backend = Arc::new(Provider {
            missing_exit,
            ..Default::default()
        });
        let session = f
            .deployment()
            .launch(backend.clone(), f.owner("one"), false)
            .await
            .unwrap();
        let profile = backend.profile();
        if !missing_exit {
            fs::rename(&profile, profile.with_file_name("original")).unwrap();
            symlink(f.path("two"), &profile).unwrap();
        }
        assert!(!session.stop().await.cleanup_confirmed);
        assert!(profile.exists() && f.path("two").exists());
    }
}
