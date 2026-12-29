use super::super::lifecycle::{Phase, Reason, Snapshot};
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::json;
use std::{os::unix::fs::symlink, rc::Rc};
use tokio_util::sync::CancellationToken;

fn status() -> Status {
    tokio::sync::watch::channel(Snapshot::default()).0
}
fn sign(mut payload: Value) -> (Trust, Vec<u8>) {
    let key = Ed25519KeyPair::from_seed_unchecked(&[1; 32]).unwrap();
    let mut der = vec![48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];
    der.extend(key.public_key().as_ref());
    payload.sort_all_objects();
    let raw = serde_json::to_vec(&payload).unwrap();
    payload["signature"] = json!({"algorithm":"ed25519","keyId":digest(&der),"payloadSha256":digest(&raw),"signatureBase64":STANDARD.encode(key.sign(&raw).as_ref())});
    payload.sort_all_objects();
    let raw = serde_json::to_vec(&payload).unwrap();
    (
        Trust {
            pin: digest(&raw),
            key: der,
            revoked: vec![],
            fixture: true,
        },
        raw,
    )
}
struct Fixture {
    _temp: tempfile::TempDir,
    root: PathBuf,
    archive: PathBuf,
    payload: Value,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join(APP);
        let mut files = std::collections::BTreeMap::new();
        let mut pins = json!({});
        let versions = json!({"browserVersion":"147.0.7727.15","nodeVersion":"24.22.1","playwrightVersion":"1.59.1"});
        let mut manifest = json!({});
        for (name, path, _) in descriptor::PINS {
            let content = if name == "node" {
                r#"#!/usr/bin/python3 -I
import base64, json, os, select, socket, sys, time
assert not any(k.startswith("NODE_") for k in os.environ)
m=json.loads(sys.stdin.readline())
probe=os.path.join(m["scratch"],"probe")
if os.path.exists(probe):
    mode=open(probe).read()
    print("EACCES", "x"*200000, sep="\n", file=sys.stderr)
    print("Cookie: sensitive\n"*80, end="", file=sys.stderr)
    print("Authorization: Bearer sensitive https://site/?ticket=sensitive", file=sys.stderr)
    print("browser-worker crash redacted,ENOSPC" if mode=="worker" else "Error: ENOSPC password=sensitive", file=sys.stderr)
    if mode=="startup": sys.exit(1)
s=socket.socket(socket.AF_UNIX)
s.bind(m["socket"])
s.listen(64)
if os.path.exists(probe) and mode=="exit": sys.exit(2)
while sys.stdin not in select.select([s, sys.stdin], [], [])[0]:
    with s.accept()[0] as client:
        line = client.makefile("rb").readline()
        if not line: continue
        request = json.loads(line)
        assert request["authority"] == m["authority"]
        assert request["generation"] == m["generation"]
        reply = {key: request[key] for key in ("generation", "id", "fence")}
        if request["method"] in ("standby.prepare", "standby.retire"):
            assert request["fence"]["providerGeneration"] == m["generation"]
            assert "page" not in request["fence"]
            fence = request["fence"]
            with open(os.path.join(m["scratch"], "standby-events"), "a") as events:
                events.write(f'{request["method"]} {fence["workspaceId"]} {fence["serviceGeneration"]} {fence["standbyEpoch"]}\n')
            barrier = os.path.join(m["scratch"], "hold-prepare")
            failure = os.path.join(m["scratch"], "fail-retire-once")
            if request["method"] == "standby.prepare":
                for _ in range(600):
                    if not os.path.exists(barrier): break
                    time.sleep(0.005)
            failed = request["method"] == "standby.retire" and os.path.exists(failure)
            if failed: os.unlink(failure)
            reply["result"] = {"confirmed": True, "cleanupConfirmed": not failed}
        elif request["method"] == "frame":
            frame = bytes.fromhex("ff d8 ff c0 00 07 08 02 58 03 20 ff d9")
            reply["result"] = {"bytes": base64.b64encode(frame).decode(), "width": 800, "height": 600}
            if request["params"].get("codec") == "hybrid":
                reply["result"].update(codec="jpeg", viewport={"width":800,"height":600,"scale":2})
                with open(os.path.join(m["scratch"], "hybrid-pulls"), "a") as pulls:
                    pulls.write(request["params"]["streamId"] + "\n")
                hold = os.path.join(m["scratch"], "hold-hybrid")
                if os.path.exists(hold):
                    os.rename(hold, hold + "-pending")
                    client.settimeout(2)
                    assert client.recv(1) == b""
        else:
            assert request["method"] == "browser.session.open"
            reply["result"] = {"confirmed": True}
        try:
            client.sendall((json.dumps(reply) + "\n").encode())
        except (BrokenPipeError, ConnectionResetError):
            # 撤权会取消在途拉帧，断开的客户端不能带走提供方和其他订阅。
            if request["method"] != "frame" or request["params"].get("codec") != "hybrid":
                raise
        if os.path.exists(probe) and mode=="disconnect": sys.exit(3)
"#
            } else {
                "fixture"
            };
            let hash = digest(content.as_bytes());
            pins[name] = json!({"path":path,"sha256":hash,"expectedCodeRequirements":"ad-hoc"});
            manifest[name] = json!({"path":path,"sha256":hash});
            files.insert(format!("{BASE}/{path}"), content.to_owned());
        }
        files.insert("Contents/MacOS/Runtime".into(), "helper".into());
        files.insert("Contents/Info.plist".into(), "plist".into());
        for path in [
            "package.json",
            "playwright-core/package.json",
            "playwright-core/index.js",
            "Browser.app/Contents/Frameworks/F.framework/Helpers/Test.app/Contents/MacOS/Test",
        ] {
            files.insert(format!("{BASE}/{path}"), "fixture".into());
        }
        files.insert(format!("{BASE}/manifest.json"), manifest.to_string());
        files.insert(format!("{BASE}/versions.json"), versions.to_string());
        let mut inventory = Vec::new();
        let mut bytes = 0;
        for (path, content) in files {
            let leaf = app.join(&path);
            fs::create_dir_all(leaf.parent().unwrap()).unwrap();
            fs::write(&leaf, &content).unwrap();
            fs::set_permissions(&leaf, fs::Permissions::from_mode(0o755)).unwrap();
            bytes += content.len();
            inventory.push(
                json!({"path":path,"type":"file","sha256":digest(content.as_bytes()),"mode":0o755}),
            );
        }
        let archive = root.join("fixture.zip");
        tree::run(
            Command::new("/usr/bin/zip")
                .current_dir(&root)
                .arg("-qr")
                .arg(&archive)
                .arg(APP),
        )
        .unwrap();
        let raw = fs::read(&archive).unwrap();
        let payload = json!({"schemaVersion":1,"platform":"darwin","arch":"arm64","minOs":"15.0","runtimeAbi":1,"securityEpoch":1,
            "components":versions,"archive":{"format":"zip","sha256":digest(&raw),"maxBytes":raw.len(),"expandedMaxBytes":bytes},"pins":pins,"inventory":inventory});
        Self {
            _temp: temp,
            root,
            archive,
            payload,
        }
    }
    fn store(&self) -> Store {
        Store::new(&self.root.join("home"), sign(self.payload.clone()).0)
    }
    fn request(&self) -> Install {
        Install {
            descriptor: sign(self.payload.clone()).1,
            media: media::Media::Offline(self.archive.clone()),
            cancel: CancellationToken::new(),
        }
    }
    fn host(&self) -> Rc<crate::server::Host> {
        let host = Rc::new(crate::server::schedules::tests::fixture(&self.root));
        *host.browsers().lifecycle.trust.borrow_mut() = Some(self.store().trust);
        host
    }
}
#[test]
fn signature_policy_and_inventory_fail_closed() {
    let f = Fixture::new();
    let (mut trust, raw) = sign(f.payload.clone());
    let descriptor = trust.verify(&raw, true).unwrap();
    assert!(capacity(0, &descriptor).is_err());
    let mut value: Value = serde_json::from_slice(&raw).unwrap();
    value["signature"]["signatureBase64"] = json!(STANDARD.encode([0; 64]));
    assert!(
        trust
            .verify(&serde_json::to_vec(&value).unwrap(), false)
            .is_err()
    );
    trust.revoked.push(descriptor.archive.sha256);
    assert_eq!(
        trust.verify(&raw, true).err().unwrap().to_string(),
        "revoked"
    );
    for (ptr, v) in [
        ("/schemaVersion", json!(2)),
        ("/arch", json!("x64")),
        ("/runtimeAbi", json!(2)),
        ("/platform", json!("linux")),
        ("/securityEpoch", json!(0)),
        ("/minOs", json!("1")),
        ("/inventory/0/path", json!("../unsafe")),
        ("/archive/sha256", json!("0".repeat(64))),
        ("/archive/expandedMaxBytes", json!(BUDGET + 1)),
        ("/pins/node/sha256", json!("a".repeat(64))),
        ("/pins/node/expectedCodeRequirements", json!("other team")),
        ("/inventory/0/mode", json!(0o6022)),
        ("/inventory/0/path", json!("Contents/MacOS/runtime")),
        ("/inventory/0/path", json!("Contents/é")),
    ] {
        let mut p = f.payload.clone();
        *p.pointer_mut(ptr).unwrap() = v;
        let (trust, raw) = sign(p);
        assert!(trust.verify(&raw, true).is_err(), "{ptr}");
    }
    let mut p = f.payload.clone();
    p["inventory"].as_array_mut().unwrap().retain(|v| {
        !v["path"]
            .as_str()
            .unwrap()
            .ends_with("playwright-core/index.js")
    });
    let (trust, raw) = sign(p);
    assert!(trust.verify(&raw, true).is_err());
}
#[test]
fn install_cancels_rehashes_and_reclaims_interrupted_staging() {
    let f = Fixture::new();
    let store = f.store();
    store.prepare(true).unwrap();
    let abandoned = store
        .root
        .join(format!(".{}.stage-abandoned", store.trust.pin));
    create(&abandoned).unwrap();
    let req = f.request();
    req.cancel.cancel();
    assert!(store.install(&req, &status()).is_err());
    fs::write(&f.archive, b"not an archive").unwrap();
    assert!(store.install(&f.request(), &status()).is_err());
    assert!(!abandoned.exists() && !store.current().exists());
}
#[test]
fn prespawn_rechecks_tree_and_ancestors() {
    let f = Fixture::new();
    let store = f.store();
    store.install(&f.request(), &status()).unwrap();
    let base = store.current().join(APP).join(BASE);
    let file = base.join("playwright-core/index.js");
    let extra = base.join("extra");
    let reject = || assert!(store.activate(&status()).is_err());
    fs::hard_link(&file, &extra).unwrap();
    reject();
    fs::remove_file(&extra).unwrap();
    fs::write(&extra, "extra").unwrap();
    reject();
    fs::remove_file(&extra).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o777)).unwrap();
    reject();
    fs::remove_file(&file).unwrap();
    reject();
    symlink(&f.archive, &file).unwrap();
    reject();
    fs::remove_file(&file).unwrap();
    fs::write(&file, "fixture").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
    store.verify(&store.current()).unwrap();
    fs::write(base.join("node"), "swapped").unwrap();
    reject();
    fs::set_permissions(&store.root, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(store.prepare(false).is_err());
}
#[test]
fn gc_requires_signed_identity_exclusive_lease_and_confirmed_exit() {
    let f = Fixture::new();
    let store = f.store();
    store.install(&f.request(), &status()).unwrap();
    let _gate = store.gate().unwrap();
    let prior = |n: u64, age: Duration| {
        let mut p = f.payload.clone();
        p["archive"]["sha256"] = json!(digest(&n.to_be_bytes()));
        let (trust, raw) = sign(p);
        let dir = store.root.join(&trust.pin);
        create(&dir).unwrap();
        fs::write(dir.join(DESCRIPTOR), raw).unwrap();
        let guard = store.lease_file(&trust.pin).unwrap();
        guard.set_modified(SystemTime::now() - age).unwrap();
        (dir, guard)
    };
    let (live, lock) = prior(1, RETENTION);
    lock.lock_shared().unwrap();
    let (stale, _) = prior(2, RETENTION + Duration::from_secs(10));
    let (recent, _) = prior(3, Duration::from_secs(30));
    let (older, _) = prior(4, Duration::from_secs(60));
    let (unclean, _) = prior(5, RETENTION);
    fs::write(
        store.root.join(format!(
            ".{}.running-orphan",
            unclean.file_name().unwrap().to_str().unwrap()
        )),
        "",
    )
    .unwrap();
    let other = store.root.join("c".repeat(64));
    create(&other).unwrap();
    let profile = f.root.join("home/browser");
    create(&profile).unwrap();
    store.prune(1024).unwrap();
    assert!(
        live.exists() && recent.exists() && other.exists() && profile.exists() && unclean.exists()
    );
    assert!(!stale.exists() && !older.exists());
    drop(lock);
    store.prune(BUDGET).unwrap();
    assert!(!live.exists() && !recent.exists() && unclean.exists());
    fs::write(store.root.join(".profile-version"), "148.0.0.0").unwrap();
    assert!(
        store
            .profile_floor(&store.verify(&store.current()).unwrap().0)
            .is_err()
    );
}
#[tokio::test]
async fn empty_store_authorized_install_single_activation_and_clean_exit() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new();
            let host = f.host();
            let service = host.browsers();
            service.init(&host);
            assert!(!service.enabled() && !service.owns("project") && !f.store().root.exists());
            assert_eq!(service.runtime_status().phase, Phase::Missing);
            let status = service.runtime_projection(&host, true, false).unwrap();
            assert_eq!(status["canManage"], true);
            assert_eq!(status["recoveryAction"], "provisionStore");
            let readonly = service.runtime_projection(&host, false, false).unwrap();
            assert_eq!(readonly["canManage"], false);
            assert_eq!(readonly["recoveryAction"], "unavailable");
            assert_eq!(
                service.runtime_status().dependency.unwrap().action,
                "prefetch"
            );
            assert!(
                service
                    .deployment()
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("prefetch")
            );
            let (a, b) = tokio::join!(
                service.install_runtime(&host, f.request()),
                service.install_runtime(&host, f.request())
            );
            assert_eq!((a, b), (Ok(()), Ok(())));
            assert_eq!(service.runtime_status().phase, Phase::Ready);
            let generation = service.deployment().unwrap().generation;
            service.init(&host);
            assert_eq!(service.deployment().unwrap().generation, generation);
            let store = f.store();
            let file = store.lease_file(&store.trust.pin).unwrap();
            assert!(file.try_lock().is_err());
            service.stop_provider().unwrap();
            assert!(file.try_lock().is_ok() && !service.enabled());
            assert!(!fs::read_dir(store.root).unwrap().any(|e| {
                e.unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".running-")
            }));
        })
        .await;
}
#[tokio::test]
async fn invalid_override_blocks_import_and_provider_loss_requires_restart() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new();
            let host = f.host();
            let service = host.browsers();
            let path = host.home.join("host/browser-deployment.json");
            symlink("missing", &path).unwrap();
            service.init(&host);
            assert_eq!(
                service.runtime_projection(&host, true, false).unwrap()["recoveryAction"],
                "unavailable"
            );
            assert!(!service.enabled());
            assert_eq!(
                service.install_runtime(&host, f.request()).await,
                Err(Reason::Blocked)
            );
            assert!(!f.store().root.exists());
            fs::remove_file(path).unwrap();
            service.install_runtime(&host, f.request()).await.unwrap();
            service
                .leases
                .borrow_mut()
                .insert("project".into(), "lease".into());
            let mut rx = service.lifecycle.status.subscribe();
            service
                .deployment()
                .unwrap()
                .bundled
                .as_ref()
                .unwrap()
                .stop()
                .unwrap();
            tokio::time::timeout(Duration::from_secs(3), rx.wait_for(|s| s.restart_required))
                .await
                .unwrap()
                .unwrap();
            assert!(!service.enabled() && service.leases.borrow().is_empty());
            assert_eq!(
                service.install_runtime(&host, f.request()).await,
                Err(Reason::Blocked)
            );
        })
        .await;
}
#[test]
fn packaged_sibling_launches_only_with_intact_pins() {
    use super::super::bundled::{Bundled, sibling};
    let f = Fixture::new();
    let host = f.host();
    let app = f.root.join(APP);
    let exe = app.join("Contents/Resources/areal-core/bin/areal");
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    fs::write(&exe, "").unwrap();
    *host.browsers().lifecycle.executable.borrow_mut() = Some(exe.clone());
    let bundle = app.join(BASE);
    assert!(sibling(&f.root.join("bin/areal")).unwrap().is_none());
    let other = f.root.join("other.app").join(BASE);
    fs::create_dir_all(other.parent().unwrap()).unwrap();
    fs::rename(&bundle, &other).unwrap();
    fs::create_dir(&bundle).unwrap();
    assert!(Bundled::launch(&host, other.clone(), None).is_err());
    fs::remove_dir(&bundle).unwrap();
    symlink(&other, &bundle).unwrap();
    assert!(sibling(&exe).is_err());
    fs::remove_file(&bundle).unwrap();
    fs::rename(other, &bundle).unwrap();
    fs::set_permissions(&bundle, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(sibling(&exe).is_err());
    fs::set_permissions(&bundle, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(sibling(&exe).unwrap(), Some(bundle.clone()));
    let (provider, _, _) = Bundled::launch(&host, bundle.clone(), None).unwrap();
    provider.stop().unwrap();

    let manifest = bundle.join("manifest.json");
    let original: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    for (key, _, _) in descriptor::PINS {
        let mut changed = original.clone();
        changed[key]["sha256"] = json!("0".repeat(64));
        fs::write(&manifest, changed.to_string()).unwrap();
        assert!(Bundled::launch(&host, bundle.clone(), None).is_err());
    }
    fs::write(&manifest, original.to_string()).unwrap();
    let worker = bundle.join(original["worker"]["path"].as_str().unwrap());
    let outside = f.root.join("outside");
    fs::rename(&worker, &outside).unwrap();
    symlink(&outside, &worker).unwrap();
    assert!(Bundled::launch(&host, bundle.clone(), None).is_err());
    fs::remove_file(&worker).unwrap();
    fs::rename(outside, &worker).unwrap();
    fs::write(worker, "tampered").unwrap();
    assert!(Bundled::launch(&host, bundle, None).is_err());
}

// ACTIVE 按进程固定，必须从真实暂存入口激活，避免污染并行运行的其他浏览器测试。
#[test]
fn staged_sibling_pins_survive_discovery_and_are_rechecked_before_launch() -> Result<()> {
    use super::super::{Deployment, bundled::sibling};
    use crate::staged_runtime;
    use areal_local_service::storage;

    let exe = std::env::current_exe()?.canonicalize()?;
    if !exe.ends_with("payload/areal-core/bin/areal") {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?.join("home");
        storage::private_dir(&home)?;
        let upgrade = staged_runtime::executable_fixture(&home)?;
        storage::write(&home.join("upgrade.json"), &upgrade)?;
        let status = Command::new(upgrade.executable())
            .env_clear()
            .env("HOME", &home)
            .args(["--exact", "server::browser_service::runtime_store::tests::staged_sibling_pins_survive_discovery_and_are_rechecked_before_launch", "--nocapture"])
            .status()?;
        assert!(status.success());
        assert_eq!(
            storage::read::<String>(&home.join("verified.json"))?,
            upgrade.selection().1
        );
        return Ok(());
    }

    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    let upgrade: staged_runtime::Upgrade = storage::read(&home.join("upgrade.json"))?;
    upgrade.activate(&home)?;
    let host = crate::server::schedules::tests::fixture(home.parent().unwrap());
    let bundle = staged_runtime::resources().unwrap().join("browser");
    assert_eq!(sibling(&exe)?, Some(bundle.clone()));
    staged_runtime::verify_group("browser")?;
    let manifest = bundle.join("manifest.json");
    let pins: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    for (key, path, _) in descriptor::PINS {
        assert_eq!(pins[key]["path"], path);
        assert_eq!(
            pins[key]["sha256"],
            storage::file_digest(&bundle.join(path))?
        );
    }
    let reject = || -> Result<()> {
        let error = Deployment::load(&host, || panic!("unexpected store fallback"))
            .err()
            .context("accepted damaged sibling")?;
        assert_eq!(error.to_string(), "staged runtime changed");
        Ok(())
    };
    // 保留全部入口的正确摘要，单独破坏签名清单覆盖的依赖。
    let dependency = bundle.join("playwright-core/package.json");
    let saved = home.join("saved");
    fs::rename(&dependency, &saved)?;
    reject()?;
    fs::rename(&saved, &dependency)?;
    fs::rename(&manifest, &saved)?;
    let mut changed = pins.clone();
    changed["worker"]["sha256"] = json!("0".repeat(64));
    fs::write(&manifest, serde_json::to_vec(&changed)?)?;
    fs::set_permissions(&manifest, fs::Permissions::from_mode(0o500))?;
    reject()?;
    fs::rename(saved, manifest)?;
    staged_runtime::verify_group("browser")?;
    let other = home.join("other/payload");
    storage::private_dir(&other.join("browser"))?;
    assert!(sibling(&other.join("areal-core/bin/areal")).is_err());
    storage::write(
        &home.join("verified.json"),
        &staged_runtime::digest().unwrap(),
    )?;
    Ok(())
}

#[test]
fn payload_without_active_runtime_is_forbidden() {
    let f = Fixture::new();
    let root = f.root.join("payload");
    fs::create_dir_all(root.join("browser")).unwrap();
    assert!(super::super::bundled::sibling(&root.join("areal-core/bin/areal")).is_err());
}

#[cfg(target_os = "macos")]
#[test]
fn codesign_enforces_inline_requirements() {
    let path = Path::new("/usr/bin/true");
    tree::verify_requirement(path, "anchor apple").unwrap();
    assert!(tree::verify_requirement(path, r#"identifier "org.example.mismatch""#).is_err());
}

#[cfg(target_os = "macos")]
#[test]
fn offline_dmg_is_copied_and_detached_even_on_inventory_failure() {
    let mut f = Fixture::new();
    let source = f.root.join("image");
    fs::create_dir(&source).unwrap();
    fs::rename(f.root.join(APP), source.join(APP)).unwrap();
    f.archive = f.root.join("runtime.dmg");
    tree::run(
        Command::new("/usr/bin/hdiutil")
            .args(["create", "-quiet", "-fs", "HFS+", "-srcfolder"])
            .arg(&source)
            .arg(&f.archive),
    )
    .unwrap();
    let bytes = fs::read(&f.archive).unwrap();
    f.payload["archive"]["sha256"] = json!(digest(&bytes));
    f.payload["archive"]["format"] = json!("dmg");
    f.payload["archive"]["maxBytes"] = json!(bytes.len());
    let store = f.store();
    store.install(&f.request(), &status()).unwrap();
    fs::remove_file(&f.archive).unwrap();
    store.verify(&store.current()).unwrap();
    f.payload["inventory"][0]["sha256"] = json!("b".repeat(64));
    fs::write(&f.archive, &bytes).unwrap();
    assert!(f.store().install(&f.request(), &status()).is_err());
    let info = Command::new("/usr/bin/hdiutil")
        .arg("info")
        .output()
        .unwrap();
    assert!(
        info.status.success()
            && !String::from_utf8_lossy(&info.stdout).contains(f.root.to_str().unwrap())
    );
}

#[test]
fn download_sources_preserve_direct_paths_and_explicit_mirror_precedence() {
    use media::download_urls;
    let descriptor = Some("https://cdn.example.org/files/metadata");
    let archive = Some("https://assets.example.org/objects/archive");
    let pair = download_urls(None, None, descriptor, archive).unwrap();
    assert_eq!(Some(pair.0.as_str()), descriptor);
    assert_eq!(Some(pair.1.as_str()), archive);
    let base = Some("https://example.org/releases");
    let expected = download_urls(None, base, None, None).unwrap();
    assert_eq!(expected.0.path(), "/releases/areal-browser-runtime-v1.json");
    assert_eq!(
        expected.1.path(),
        "/releases/AReaL-Browser-Runtime-macos-arm64.dmg"
    );
    assert_eq!(
        download_urls(base, None, descriptor, archive).unwrap(),
        expected
    );
    assert!(download_urls(None, base, descriptor, archive).is_err());
    assert!(download_urls(None, None, None, None).is_err());
    for invalid in [
        None,
        Some(""),
        Some("http://example.org/file"),
        Some("https://user:pass@example.org/file"),
        Some("https://example.org/file?"),
        Some("https://example.org/file#"),
        Some("https://example.org/file?query"),
        Some("https://example.org/file#fragment"),
    ] {
        assert!(download_urls(None, None, invalid, archive).is_err());
        assert!(download_urls(None, None, descriptor, invalid).is_err());
    }
}

#[tokio::test]
async fn mirror_rejects_insecure_and_credential_urls_before_transport() {
    for url in [
        "http://example.invalid/runtime",
        "https://user@example.invalid/runtime",
        "https://example.invalid/runtime?query",
    ] {
        let f = Fixture::new();
        let store = f.store();
        let mut request = f.request();
        request.media = media::Media::Mirror(url.parse().unwrap(), Default::default());
        let result = tokio::task::spawn_blocking(move || store.install(&request, &status()))
            .await
            .unwrap();
        assert_eq!(result.unwrap_err().to_string(), "blocked");
        assert!(!f.store().current().exists());
    }
}

#[tokio::test]
async fn https_mirror_uses_verified_tls_and_retries_before_commit() {
    use rustls::{ServerConfig, ServerConnection, StreamOwned, pki_types::PrivatePkcs8KeyDer};
    let f = Fixture::new();
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("https://{}/runtime", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let issued = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let der = issued.cert.der().clone();
    let pem = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
        STANDARD.encode(&der)
    );
    let network = crate::network::NetworkInput {
        extra_ca_pem: vec![pem],
        ..Default::default()
    };
    let tls = ServerConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![der],
            PrivatePkcs8KeyDer::from(issued.key_pair.serialize_der()).into(),
        )
        .unwrap();
    let tls = std::sync::Arc::new(tls);
    let archive = fs::read(&f.archive).unwrap();
    let server = std::thread::spawn(move || {
        for (index, status) in [
            "301 Moved",
            "503 Service Unavailable",
            "302 Found",
            "303 See Other",
            "307 Temporary Redirect",
            "308 Permanent Redirect",
            "200 OK",
        ]
        .into_iter()
        .enumerate()
        {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut stream = StreamOwned::new(ServerConnection::new(tls.clone()).unwrap(), stream);
            let mut request = [0; 4096];
            let n = stream.read(&mut request).unwrap();
            let expected = if index == 0 || index == 2 {
                "GET /runtime HTTP/1.1".into()
            } else {
                format!("GET /asset/{}?sig=fixture HTTP/1.1", index - 1)
            };
            assert!(request[..n].starts_with(expected.as_bytes()));
            if status.starts_with('3') {
                write!(stream,"HTTP/1.1 {status}\r\nLocation: /asset/{index}?sig=fixture\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                stream.flush().unwrap();
                continue;
            }
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                archive.len()
            )
            .unwrap();
            if status == "200 OK" {
                stream.write_all(&archive).unwrap();
            }
            stream.flush().unwrap();
        }
    });
    let mut request = f.request();
    request.media = media::Media::Mirror(url, network);
    let store = f.store();
    tokio::task::spawn_blocking(move || store.install(&request, &status()))
        .await
        .unwrap()
        .unwrap();
    server.join().unwrap();
    f.store().verify(&f.store().current()).unwrap();
}

#[tokio::test]
async fn browser_runtime_control_requires_intent_and_never_replays_import() {
    tokio::task::LocalSet::new().run_until(async{
        let f=Fixture::new();
        let host=f.host();
        let generation=&host.identity.generation;
        let path=f.root.join(DESCRIPTOR);
        fs::write(&path,f.request().descriptor).unwrap();
        let id=super::super::uuid();
        let mut params=json!({"archive":f.archive,"descriptor":path,"commandId":id,"expectedGeneration":generation});
        let import=|params:&Value|host.runtime_control("browser.runtime.import",params.clone(),None);
        assert!(import(&params).is_err());
        assert!(!f.store().root.exists());
        params["userIntent"]=json!(true);
        let mut stale=params.clone();
        stale["expectedGeneration"]=json!("old");
        assert!(import(&stale).is_err());
        let mut changes=host.browsers().lifecycle.status.subscribe();
        let accepted=import(&params).unwrap();
        assert_eq!(accepted["operationId"],id);
        assert_eq!(import(&params).unwrap()["operationId"],id);
        params["descriptor"]=json!("/different");
        assert!(import(&params).is_err());
        tokio::time::timeout(Duration::from_secs(15),changes.wait_for(|v|matches!(v.phase,Phase::Ready|Phase::Missing))).await.unwrap().unwrap();
        let status=host.runtime_control("browser.runtime.status",json!({"expectedGeneration":generation}),None).unwrap();
        assert_eq!(status["phase"],"ready","{status}");
        assert_eq!(status["installedVersions"][0]["digest"],status["digest"]);
        serde_json::from_value::<areal_protocol::host::BrowserRuntimeStatus>(status).unwrap();
        assert_eq!(host.receipt(&id).unwrap().unwrap().receipt["state"],"completed");
        host.browsers().stop_provider().unwrap();
    }).await;
}

#[tokio::test]
#[ignore = "需要独立的本机测试签名介质和测试公钥"]
async fn offline_runtime_real_browser_from_isolated_test_media() {
    tokio::task::LocalSet::new().run_until(real_browser()).await;
}

async fn real_browser() {
    let dir = PathBuf::from(std::env::var_os("AREAL_TEST_RUNTIME_MEDIA").unwrap());
    let path = dir.join(DESCRIPTOR);
    let raw = fs::read(&path).unwrap();
    let mut trust = Trust {
        pin: digest(&raw),
        key: fs::read(dir.join("public.der")).unwrap(),
        fixture: false,
        revoked: vec![],
    };
    assert!(trust.verify(&raw, true).is_err());
    trust.fixture = true;
    trust.verify(&raw, true).unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = Rc::new(crate::server::schedules::tests::fixture(root.path()));
    let binding = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let config =
        json!({"hostId":host.identity.host_id,"port":binding.local_addr().unwrap().port()});
    fs::write(host.home.join("host/web-bind.json"), config.to_string()).unwrap();
    let store = Store::new(&host.home, trust.clone());
    let service = host.browsers();
    *service.lifecycle.trust.borrow_mut() = Some(trust);
    service.init(&host);
    assert_eq!(service.runtime_status().phase, Phase::Missing);
    let mut changes = service.lifecycle.status.subscribe();
    let id = super::super::uuid();
    let params = json!({"archive":dir.join("test.zip"),"descriptor":path,"commandId":id,"expectedGeneration":host.identity.generation,"userIntent":true});
    let accepted = host
        .runtime_control("browser.runtime.import", params, None)
        .unwrap();
    assert_eq!(accepted["operationId"], id);
    tokio::time::timeout(
        Duration::from_secs(120),
        changes.wait_for(|v| matches!(v.phase, Phase::Ready | Phase::Missing)),
    )
    .await
    .unwrap()
    .unwrap();
    let status = host
        .runtime_control(
            "browser.runtime.status",
            json!({"expectedGeneration":host.identity.generation}),
            None,
        )
        .unwrap();
    eprintln!("runtime {status}");
    assert_eq!(status["phase"], "ready");
    assert_eq!(status["digest"], store.pin());
    assert!(
        status["version"].as_str().is_some_and(|v| !v.is_empty()),
        "expected bundled runtime version in status: {status}"
    );
    let deployment = service.deployment().unwrap();
    assert!(!deployment.candidate);
    let generation = deployment.generation;
    service.init(&host);
    assert_eq!(generation, service.deployment().unwrap().generation);
    let workspace = root.path().join("workspace").canonicalize().unwrap();
    deployment
        .bundled
        .as_ref()
        .unwrap()
        .bind("project", &workspace)
        .unwrap();
    let fence = json!({"page":{"target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},"pageId":super::super::uuid(),"providerGeneration":generation,"sessionId":super::super::uuid()},"pageGeneration":1,"documentGeneration":1,"controlEpoch":1});
    let open = deployment
        .request_checked(
            "browser.session.open",
            &fence,
            &json!({"viewport":{"width":800,"height":600,"scale":1},"initialUrl":"about:blank"}),
            || deployment.current(),
        )
        .await
        .unwrap();
    assert_eq!(open["confirmed"], true, "{open}");
    // 通过系统分配的回环端口确认真实 Chromium 导航到了本次夹具页面。
    let site = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/runtime-check", site.local_addr().unwrap());
    let hit = tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (socket, _) = site.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        let mut request = String::new();
        reader.read_line(&mut request).await.unwrap();
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nready")
            .await
            .unwrap();
        request
    });
    let navigation = deployment
        .request_checked(
            "browser.page.command",
            &fence,
            &json!({"op":"navigate","url":url}),
            || deployment.current(),
        )
        .await
        .unwrap();
    assert_eq!(navigation["confirmed"], true, "{navigation}");
    let request = tokio::time::timeout(Duration::from_secs(10), hit)
        .await
        .unwrap()
        .unwrap();
    assert!(request.starts_with("GET /runtime-check HTTP/"));
    eprintln!("Chromium {request}");
    let fence = navigation["next"].clone();
    let close = deployment
        .request_checked("browser.close", &fence, &json!({}), || deployment.current())
        .await
        .unwrap();
    assert_eq!(close["cleanupConfirmed"], true);
    service.stop_provider().unwrap();
    assert!(store.lease_file(store.pin()).unwrap().try_lock().is_ok());
    assert!(!fs::read_dir(store.root).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".running-")
    }));
}

impl super::super::BrowserService {
    pub(in crate::server) async fn wait_for_activation(&self) {
        let mut changes = self.lifecycle.status.subscribe();
        tokio::time::timeout(
            Duration::from_secs(15),
            changes.wait_for(|s| matches!(s.phase, Phase::Ready | Phase::Missing)),
        )
        .await
        .unwrap()
        .unwrap();
    }

    pub(in crate::server) fn isolated_download(
        &self,
    ) -> (tempfile::TempDir, impl FnOnce(&Self) + use<>) {
        let (root, media) = self.isolated_runtime_media();
        self.lifecycle.download.replace(Some(media));
        let trust = self.lifecycle.trust.borrow().clone();
        (root, move |next| {
            next.lifecycle.trust.replace(trust);
        })
    }

    pub(in crate::server) fn isolated_runtime_media(&self) -> (tempfile::TempDir, Value) {
        let fixture = Fixture::new();
        *self.lifecycle.trust.borrow_mut() = Some(fixture.store().trust);
        let descriptor = fixture.root.join(DESCRIPTOR);
        fs::write(&descriptor, fixture.request().descriptor).unwrap();
        let params = json!({"userIntent":true,"commandId":super::super::uuid(),"archive":fixture.archive,"descriptor":descriptor});
        (fixture._temp, params)
    }
}

#[tokio::test]
async fn scope_rechecks_pins_before_each_worker_entry() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new();
            let host = f.host();
            let service = host.browsers();
            service.install_runtime(&host, f.request()).await.unwrap();
            let deployment = service.deployment().unwrap();
            let provider = deployment.bundled.as_ref().unwrap();
            provider.bind("project", &f.root.join("workspace")).unwrap();
            let fence = json!({"workspaceId":"project"});
            let scope = |method: &str| provider.scope(&mut json!({"method":method}), &fence);
            let methods = [
                "standby.prepare",
                "browser.profile.query",
                "browser.profile.command",
                "browser.session.open",
            ];
            for method in methods {
                scope(method).unwrap();
            }
            fs::write(
                f.store().current().join(APP).join(BASE).join("node"),
                "swapped",
            )
            .unwrap();
            for method in methods {
                assert_eq!(
                    scope(method).unwrap_err().to_string(),
                    "FORBIDDEN",
                    "{method}"
                );
            }
            service.stop_provider().unwrap();
        })
        .await;
}

#[tokio::test]
async fn provider_crash_tail_is_bounded_and_failure_only() {
    if let Ok(mode) = std::env::var("AREAL_TEST_PROVIDER_PROBE") {
        tokio::task::LocalSet::new()
            .run_until(async {
                let f = Fixture::new();
                let host = f.host();
                let scratch = host.home.join("browser");
                fs::DirBuilder::new().mode(0o700).create(&scratch).unwrap();
                fs::write(scratch.join("probe"), &mode).unwrap();
                let service = host.browsers();
                let installed = service.install_runtime(&host, f.request()).await;
                assert_eq!(installed.is_err(), mode == "startup");
                if installed.is_ok() {
                    assert_eq!(service.stop_provider().is_err(), mode == "exit");
                }
            })
            .await;
        return;
    }
    for mode in ["startup", "exit", "clean", "worker"] {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "provider_crash_tail_is_bounded_and_failure_only",
                "--nocapture",
            ])
            .env("AREAL_TEST_PROVIDER_PROBE", mode)
            .output()
            .unwrap();
        let log = String::from_utf8(output.stderr).unwrap();
        assert!(output.status.success(), "{log}");
        assert!(!log.contains("sensitive") && !log.contains("EACCES"));
        let lines: Vec<_> = log
            .lines()
            .filter(|l| l.contains("Browser failure:"))
            .collect();
        assert_eq!(lines.len(), usize::from(mode != "clean"), "{mode} {log}");
        if mode == "worker" {
            assert!(lines[0].ends_with("component=worker stage=crash tail=redacted,ENOSPC"));
        } else if mode != "clean" {
            assert!(lines[0].ends_with(&format!(
                "component=provider stage={mode} tail={}ENOSPC",
                "redacted,".repeat(31)
            )));
        }
    }
}

#[tokio::test]
async fn provider_exit_fences_old_pages_and_reopens_only_after_restart() {
    tokio::task::LocalSet::new()
        .run_until(restart_after_provider_exit())
        .await;
}

async fn restart_after_provider_exit() {
    use super::super::Authority;
    let f = Fixture::new();
    let probe = f.root.join("home/browser/probe");
    let mut previous: Option<Value> = None;
    for crash in [true, false] {
        let host = f.host();
        let service = host.browsers();
        if crash {
            create(probe.parent().unwrap()).unwrap();
            fs::write(&probe, "disconnect").unwrap();
            service.install_runtime(&host, f.request()).await.unwrap();
        } else {
            fs::remove_file(&probe).unwrap();
            service.init(&host);
        }
        let mut status = service.lifecycle.status.subscribe();
        let deployment = service.deployment().unwrap();
        deployment
            .bundled
            .as_ref()
            .unwrap()
            .bind("project", &f.root.join("workspace"))
            .unwrap();
        let params = json!({"target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},"viewport":{"width":800,"height":600,"scale":1}});
        let page = service
            .reserve(
                "local-desktop",
                "project",
                "lease".into(),
                Authority::default(),
                &params,
            )
            .unwrap();
        let fence = &page.snapshot()["fence"];
        if let Some(old) = previous.as_ref() {
            assert_ne!(
                fence["page"]["providerGeneration"],
                old["providerGeneration"]
            );
            assert!(service.lookup(old, "local-desktop", "project").is_err());
        }
        let client = service.connect("viewer", true, vec![]);
        client
            .subscriptions
            .borrow_mut()
            .open(page.clone(), &json!({"frames":true}), true)
            .unwrap();
        assert!(!client.subscriptions.borrow().is_empty());
        service
            .leases
            .borrow_mut()
            .insert("project".into(), "lease".into());
        let result = deployment
            .request_checked("browser.session.open", fence, &params, || {
                deployment.current()
            })
            .await
            .unwrap();
        assert_eq!(result["confirmed"], true);
        if crash {
            tokio::time::timeout(
                Duration::from_secs(3),
                status.wait_for(|s| s.restart_required),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(page.snapshot()["phase"], "failed");
            assert_eq!(page.snapshot()["cleanupConfirmed"], false);
            assert!(service.pages.borrow().is_empty());
            assert!(service.deployment().is_err());
            assert!(client.subscriptions.borrow().is_empty());
            assert!(service.leases.borrow().is_empty());
            let projection = service.runtime_projection(&host, true, false).unwrap();
            assert_eq!(projection["phase"], "draining");
            assert_eq!(projection["restartRequired"], true);
            assert_eq!(projection["recoveryAction"], "restartHost");
            previous = Some(fence["page"].clone());
        } else {
            service.stop_provider().unwrap();
        }
    }
}

#[tokio::test]
async fn broken_sibling_blocks_valid_store_and_reprovision() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new();
            let host = f.host();
            let store = f.store();
            store.install(&f.request(), &status()).unwrap();
            assert!(store.activate(&status()).unwrap().is_some());
            let res = f.root.join("payload");
            let exe = res.join("areal-core/bin/areal");
            fs::create_dir_all(exe.parent().unwrap()).unwrap();
            fs::write(&exe, "").unwrap();
            let bundle = res.join("browser");
            fs::create_dir(&bundle).unwrap();
            fs::write(bundle.join("manifest.json"), "{}").unwrap();
            let service = host.browsers();
            *service.lifecycle.executable.borrow_mut() = Some(exe);
            service.init(&host);
            let failed = service.runtime_projection(&host, true, false).unwrap();
            assert_eq!(failed["phase"], "missing");
            assert_eq!(failed["recoveryAction"], "repairBundle");
            assert!(!service.enabled());
            assert_eq!(
                service.install_runtime(&host, f.request()).await,
                Err(Reason::Blocked)
            );
            fs::rename(bundle, res.join("removed")).unwrap();
            service.init(&host);
            assert!(service.enabled());
            service.stop_provider().unwrap();
        })
        .await;
}

#[test]
fn provider_projection_separates_disk_and_active_mode() {
    for (configured, effective, reason) in [
        (json!("auto"), "hostChromium", "autoResolved"),
        (json!("hostChromium"), "hostChromium", "pinnedHostChromium"),
        (
            json!("disabledForExternalMcp"),
            "disabled",
            "disabledByConfig",
        ),
        (Value::Null, "disabled", "invalidConfig"),
    ] {
        let f = Fixture::new();
        let host = f.host();
        let path = host.home.join("host/browser-provider.json");
        let raw = if configured.is_null() {
            "{".into()
        } else {
            json!({"browserProviderMode":configured}).to_string()
        };
        fs::write(&path, raw).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let router = &host.browsers().router;
        router.configure(&path);
        assert_eq!(
            router.effective(&host),
            json!({"configuredMode":configured,"effectiveMode":effective,"reason":reason,"restartRequiredToApply":false})
        );
        fs::remove_file(path).unwrap();
        assert_eq!(
            router.effective(&host)["restartRequiredToApply"],
            configured != "auto"
        );
        assert_eq!(router.effective(&host)["effectiveMode"], effective);
    }
}

#[tokio::test]
async fn saved_network_and_silent_prefetch_failure_preserve_manual_install() {
    tokio::task::LocalSet::new().run_until(async {
        let f=Fixture::new();
        let host=f.host();
        let service=host.browsers();
        let library=crate::server::library_store::source_home(&host,"host").unwrap();
        areal_local_service::storage::private_dir(&library).unwrap();
        let path=library.join("library.json");
        let settings=json!({"settings":{"httpProxy":"http://127.0.0.1:3128","httpProxyNoProxy":"bypass.example"}});
        areal_local_service::storage::write(&path,&settings).unwrap();
        let net=media::desktop_network(&host).await.unwrap();
        assert_eq!(net.proxies["HTTPS_PROXY"],"http://127.0.0.1:3128");
        assert!(net.proxies["NO_PROXY"].contains("bypass.example"));
        let mut bad=settings;
        bad["settings"]["httpProxyCaCertPath"]=json!(f.root.join("missing.pem"));
        areal_local_service::storage::write(&path,&bad).unwrap();
        assert!(media::desktop_network(&host).await.is_err());
        let (media,_)=service.isolated_download();
        fs::write(media.path().join(DESCRIPTOR),b"{}").unwrap();
        let id=super::super::uuid();
        service.start_runtime(&host,id,json!({"trigger":"desktopPrefetch"}),"fixture".into()).unwrap();
        service.wait_for_activation().await;
        assert!(service.runtime_status().reason.is_none());
        assert_eq!(service.runtime_status().phase,Phase::Missing);
        let (_media,params)=service.isolated_runtime_media();
        service.start_runtime(&host,super::super::uuid(),params,"manual".into()).unwrap();
        service.wait_for_activation().await;
        assert_eq!(service.runtime_status().phase,Phase::Ready);
        service.stop_provider().unwrap();
    }).await;
}
