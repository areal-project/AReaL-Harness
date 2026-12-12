use super::*;

// 与 Chromium 一样，辅助进程还可继续派生 renderer；退出回执必须晚于整棵树。
const PROVIDER: &str = r#"
import os, pathlib, signal, time
def record(role):
    pathlib.Path(role).write_text(str(os.getpid()))
def child(role):
    record(role)
    if role == 'helper' and not os.fork():
        child('renderer')
    time.sleep(15)
    os._exit(0)
record('provider')
for role in ['helper','gpu','utility']:
    if not os.fork(): child(role)
while not pathlib.Path('renderer').exists(): time.sleep(.005)
print('ready',flush=True)
while not pathlib.Path('finish').exists(): time.sleep(.01)
mode = pathlib.Path('finish').read_text()
if mode == 'crash': os.kill(os.getpid(), signal.SIGKILL)
if mode == 'normal':
    for role in ['renderer','helper','gpu','utility']:
        os.kill(int(pathlib.Path(role).read_text()),signal.SIGTERM)
    for _ in range(3): os.wait()
os._exit(17 if mode=='startup_failure' else 0)
"#;

struct Tree {
    _directory: tempfile::TempDir,
    root: PathBuf,
    pids: Vec<i32>,
    events: mpsc::Receiver<Event>,
}
impl Tree {
    async fn start(backend: &NativeBackend, id: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let mut request = execution(&root, "");
        request.process_id = id.into();
        // Linux 此处需在宿主 PID 命名空间逐个核对后代，路径隔离另由准入测试覆盖。
        #[cfg(target_os = "linux")]
        {
            request.scope_access = ScopeAccess::Unrestricted;
            request.network = areal_runtime_protocol::NetworkRequest::Inherit;
        }
        request.argv = vec![
            "/usr/bin/python3".into(),
            "-I".into(),
            "-S".into(),
            "-c".into(),
            PROVIDER.into(),
        ];
        let mut events = backend.start(request).await.unwrap();
        let pids = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let pids: Vec<i32> = ["provider", "helper", "renderer", "utility", "gpu"]
                    .iter()
                    .filter_map(|role| std::fs::read_to_string(root.join(role)).ok()?.parse().ok())
                    .collect();
                if pids.len() == 5 {
                    break pids;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(events.recv().await, Some(Event::Output(..))));
        Self {
            _directory: directory,
            root,
            pids,
            events,
        }
    }
    fn finish(&self, mode: &str) {
        std::fs::write(self.root.join("mode"), mode).unwrap();
        std::fs::rename(self.root.join("mode"), self.root.join("finish")).unwrap();
    }
    async fn stopped(mut self, backend: &NativeBackend, mode: &str) {
        let (_, code) = collect(&mut self.events, backend).await;
        match mode {
            "normal" | "early" => assert_eq!(code, Some(0)),
            "startup_failure" => assert_eq!(code, Some(17)),
            "crash" => assert_eq!(code, None),
            _ => {}
        }
        for pid in self.pids {
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "{mode}: {pid} survived");
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        }
    }
}

#[tokio::test]
async fn browser_supervision_reaps_tree_and_preserves_sibling() {
    let profile = if cfg!(target_os = "linux") {
        SandboxProfile::FullAccess
    } else {
        SandboxProfile::Native
    };
    let backend = NativeBackend::launch_with_profile(profile).await.unwrap();
    let sibling = Tree::start(&backend, "sibling").await;
    for mode in [
        "normal",
        "early",
        "startup_failure",
        "crash",
        "cancel",
        "shutdown",
    ] {
        let tree = Tree::start(&backend, mode).await;
        match mode {
            "cancel" => backend.terminate(mode).await.unwrap(),
            "shutdown" => backend.shutdown().await.unwrap(),
            _ => tree.finish(mode),
        }
        tree.stopped(&backend, mode).await;
        if mode != "shutdown" {
            for &pid in &sibling.pids {
                assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
            }
        }
    }
    sibling.stopped(&backend, "shutdown").await;
}

#[tokio::test]
async fn browser_supervision_restricted_provider_start_and_cleanup() {
    use areal_runtime_supervisor::browser_policy::{BrowserDeployment, BrowserOwner, PinnedBinary};
    use std::os::unix::fs::PermissionsExt;
    let backend = Arc::new(
        NativeBackend::launch_with_profile(SandboxProfile::Native)
            .await
            .unwrap(),
    );
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let binary = |name: &str, script: &str, sha256| {
        let path = root.join(name);
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o500)).unwrap();
        PinnedBinary { path, sha256 }
    };
    let scratch = root.join("scratch");
    let workspace = root.join("workspace");
    std::fs::create_dir(&scratch).unwrap();
    std::fs::create_dir(&workspace).unwrap();
    std::fs::set_permissions(&scratch, std::fs::Permissions::from_mode(0o700)).unwrap();
    let deployment = BrowserDeployment {
        provider: binary(
            "provider",
            r#"#!/bin/sh
set -eu
test "$1" = --chromium
test "$3" = --profile
test "$4" = "$HOME"
test "$5" = --headless
test -z "${SSH_AUTH_SOCK:-}${PROVIDER_API_KEY:-}"
"$2" &
echo READY
read -r stop || exit 0
"#,
            [
                245, 249, 4, 45, 52, 75, 107, 206, 221, 20, 58, 125, 184, 3, 183, 249, 152, 166,
                187, 222, 65, 78, 179, 0, 97, 63, 39, 194, 150, 71, 173, 149,
            ],
        ),
        chromium: binary(
            "chromium",
            r#"#!/bin/sh
exec /bin/sleep 12
"#,
            [
                195, 219, 227, 134, 97, 249, 49, 255, 231, 185, 21, 7, 148, 173, 246, 99, 39, 11,
                137, 0, 5, 51, 37, 1, 220, 177, 15, 33, 46, 77, 11, 5,
            ],
        ),

        scratch: scratch.clone(),
        network: areal_runtime_protocol::NetworkRequest::Deny,
        display_session: None,
    };
    let owner = BrowserOwner {
        workspace,
        user: "user".into(),
        host: "host".into(),
        auth_domain: "isolated".into(),
    };
    let session = deployment
        .launch(backend.clone(), owner, false)
        .await
        .unwrap();
    assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 1);
    assert!(session.stop().await.cleanup_confirmed);
    assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);
    backend.shutdown().await.unwrap();
}
