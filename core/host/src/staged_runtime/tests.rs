use super::*;
use serde_json::json;
use std::os::unix::fs::{PermissionsExt, symlink};

fn stage(
    cache: &Path,
    source: &Path,
    version: &str,
    authenticate: impl FnOnce(&Candidate) -> Result<()>,
) -> Result<Candidate> {
    bundle::seal(source, version, &signature::test_key())?;
    let inventory = bundle::inspect(source, version)?;
    authenticate(&inventory.candidate)?;
    bundle::stage(cache, source, inventory)
}

pub(super) fn fixture(root: &Path) -> PathBuf {
    let resources = root.join(RES);
    let hash = storage::digest(b"asset");
    let write = |name: &str, data: &[u8]| {
        let p = resources.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, data).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
    };
    let mut core = json!({"manifestVersion":2,"apiVersion":"areal.core.v1","files":{},
        "stateVersion":areal_engine::state_version(),"coreBuild":{"stateVersion":areal_engine::state_version(),"apiVersion":"areal.core.v1",
        "inputHash":"a".repeat(64),"sourceRevision":"abc","workingTree":"false"},
        "sourceRevision":"abc","workingTree":false});
    for name in [
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ] {
        let path = if name == "areal" {
            "bin/areal".to_owned()
        } else {
            format!("libexec/areal/{name}")
        };
        write(&format!("areal-core/{path}"), b"asset");
        core["files"][path] = json!(hash);
    }
    write(
        "areal-core/manifest.json",
        &serde_json::to_vec(&core).unwrap(),
    );
    let mut pins = json!({});
    for (key, name) in [
        ("runtime", "areal-browser-worker"),
        ("node", "node"),
        (
            "chromium",
            areal_local_service::distribution::CHROMIUM_ENTRY,
        ),
        ("provider", "dist/modeBProvider.cjs"),
        ("worker", "dist/modeBWorker.cjs"),
    ] {
        write(&format!("browser/{name}"), b"asset");
        pins[key] = json!({"path":name,"sha256":hash});
    }
    write("browser/manifest.json", &serde_json::to_vec(&pins).unwrap());
    for path in [
        "browser/versions.json",
        "browser/package.json",
        "browser/playwright-core/package.json",
        "web/index.html",
        "host-build.json",
    ] {
        write(path, b"{}");
    }
    let relay = ["src/host-runner.mjs", "node_modules/ws/package.json"];
    let files = relay.map(|path| {
        write(&format!("areal-relay/{path}"), b"asset");
        json!({"path":path,"sha256":hash})
    });
    write(
        "areal-relay/bundle.json",
        &serde_json::to_vec(&json!({"version":"1","files":files})).unwrap(),
    );
    resources
}

#[test]
fn concurrent_spaces_share_bytes_but_hold_distinct_durable_leases() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let source = fixture(&base.join("distribution"));
    let cache = base.join("cache");
    storage::private_dir(&cache).unwrap();
    let run = |name: &str| {
        let home = base.join(name);
        storage::private_dir(&home).unwrap();
        let c = stage(&cache, &source, "0.1.35", |_| Ok(())).unwrap();
        let r = choose(&cache, &home, "stable", Some(&c), true).unwrap();
        (lease_path(&cache, &home, &c), r)
    };
    let ((a, one), (b, two)) = std::thread::scope(|s| {
        let first = s.spawn(|| run("a"));
        let second = run("b");
        (first.join().unwrap(), second)
    });
    assert_eq!(one.root, two.root);
    assert_ne!(a, b);
    for path in [&a, &b] {
        assert!(
            storage::open_private(path, false)
                .unwrap()
                .try_lock()
                .is_err()
        );
    }
    fs::remove_dir_all(base.join("distribution")).unwrap();
    drop(one);
    bundle::verify(&two.root, &two.candidate).unwrap();
    assert!(runtime_gc_preview(&cache).unwrap().is_empty());
    drop(two);
    assert!(runtime_gc_preview(&cache).unwrap().is_empty());
    fs::remove_file(a).unwrap();
    assert!(runtime_gc_preview(&cache).unwrap().is_empty());
    let digest = storage::read::<Candidate>(&b).unwrap().digest;
    fs::remove_file(b).unwrap();
    assert_eq!(
        runtime_gc_preview(&cache).unwrap().as_slice(),
        std::slice::from_ref(&digest)
    );
    assert!(cache.join(digest).exists());
}

#[test]
fn stale_corrupt_revoked_or_incomplete_bundle_never_replaces_content() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let cache = base.join("cache");
    storage::private_dir(&cache).unwrap();
    let source = fixture(&base.join("package"));
    assert!(stage(&cache, &source, "0.1.35", |_| anyhow::bail!("untrusted")).is_err());
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    let changed = source.join("areal-core/bin/areal");
    assert!(
        stage(&cache, &source, "0.1.35", |_| {
            fs::write(&changed, b"replaced")?;
            Ok(())
        })
        .is_err()
    );
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    fs::write(changed, b"asset").unwrap();
    let stage = || stage(&cache, &source, "0.1.35", |_| Ok(()));
    let candidate = stage().unwrap();
    let root = cache.join(&candidate.digest);
    let home = base.join("home");
    storage::private_dir(&home).unwrap();
    let select = || choose(&cache, &home, "stable", Some(&candidate), true);
    select().unwrap();
    storage::private_dir(&cache.join("revoked")).unwrap();
    let revoked = cache.join("revoked").join(&candidate.digest);
    fs::write(&revoked, b"").unwrap();
    assert!(select().is_err());
    fs::remove_file(&revoked).unwrap();
    symlink("unknown", &revoked).unwrap();
    assert!(select().is_err());
    assert!(stage().is_err());
    fs::remove_file(revoked).unwrap();
    let link = root.join(RES).join("areal-core/link");
    symlink(root.join(EXE), &link).unwrap();
    assert!(stage().is_err());
    fs::remove_file(link).unwrap();
    fs::set_permissions(root.join(EXE), fs::Permissions::from_mode(0o400)).unwrap();
    assert!(select().is_err());
    fs::set_permissions(root.join(EXE), fs::Permissions::from_mode(0o500)).unwrap();
    fs::write(root.join("manifest.json"), b"{}").unwrap();
    assert!(stage().is_err());
    assert_eq!(fs::read(root.join("manifest.json")).unwrap(), b"{}");
    fs::remove_file(source.join("browser/node")).unwrap();
    assert!(stage().is_err());
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 3);
}

#[test]
fn selector_serializes_competing_offline_clients_and_isolates_channels() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let cache = base.join("cache");
    storage::private_dir(&cache).unwrap();
    let source = fixture(&base.join("bundle"));
    let version = |v| stage(&cache, &source, v, |_| Ok(())).unwrap();
    let low = version("0.1.34");
    let high = version("0.1.35");
    let beta = version("0.1.36-beta.2");
    let dev = version("0.1.37-dev.1");
    assert!(decide(None, Some(&beta), "stable").is_err());
    assert!(decide(None, Some(&dev), "beta").is_err());
    assert!(decide(None, Some(&high), "beta").is_ok());
    assert_eq!(decide(Some(&high), Some(&low), "stable").unwrap(), high);
    assert_eq!(decide(Some(&low), Some(&high), "stable").unwrap(), high);
    let mut rebuild = high.clone();
    rebuild.digest = "f".repeat(64);
    assert_eq!(decide(Some(&high), Some(&rebuild), "stable").unwrap(), high);
    let home = base.join("space");
    storage::private_dir(&home).unwrap();
    let register = |c: &Candidate, channel: &str| {
        let lock = storage::open_private(&home.join("host.lock"), true).unwrap();
        fs2::FileExt::lock_exclusive(&lock).unwrap();
        choose(&cache, &home, channel, Some(c), true).unwrap();
    };
    std::thread::scope(|s| {
        s.spawn(|| register(&low, "stable"));
        register(&high, "stable");
    });
    register(&beta, "beta");
    register(&dev, "dev");
    let read = || choose(&cache, &home, "stable", None, false);
    assert_eq!(read().unwrap().candidate, high);
    storage::private_dir(&home.join("host")).unwrap();
    storage::private_dir(&base.join("manager")).unwrap();
    let installed = crate::ServiceInstallation::at(
        home.clone(),
        &base.join("manager"),
        &std::env::current_exe().unwrap(),
    )
    .unwrap();
    storage::write_bytes(
        &installed.descriptor,
        installed.contents().unwrap().as_bytes(),
    )
    .unwrap();
    storage::write(&home.join("host/service-install.json"), &installed).unwrap();
    assert!(crate::ServiceInstallation::status(&home).unwrap()["installed"] == true);
    assert!(read().is_err());
    for name in ["service-install.json", "update.json"] {
        let path = home.join("host").join(name);
        storage::write(&path, &json!({})).unwrap();
        assert!(read().is_err());
        fs::remove_file(path).unwrap();
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn signed_package_inventory_when_supplied() {
    let Some(source) = std::env::var_os("AREAL_TEST_SIGNED_RESOURCES") else {
        return;
    };
    let source = PathBuf::from(source).canonicalize().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let cache = temp.path().canonicalize().unwrap();
    let team = signature::team(&source.join("areal-core/bin/areal"))
        .await
        .unwrap();
    let home = cache.join("space");
    storage::private_dir(&home).unwrap();
    let exe = source.join("areal-core/bin/areal");
    let StageLaunch::Selected(digest) = register(&cache, &home, "stable", &exe).await.unwrap()
    else {
        panic!("signed runtime not registered");
    };
    let staged = cache.join(&digest);
    let selected = storage::read::<Selector>(&home.join(SELECTOR))
        .unwrap()
        .channels
        .remove("stable")
        .unwrap();
    assert_eq!(digest, selected.digest);
    assert!(lease_path(&cache, &home, &selected).is_file());
    assert!(signature::source(&source, "0000000000").await.is_err());
    assert!(signature::staged(&staged, "0000000000").await.is_err());
    signature::staged(&staged, &team).await.unwrap();
    let bin = staged.join(RES).join("areal-core/bin");
    let directory = areal_local_service::runtime_bin_dir(&bin);
    assert!(directory.join("areal-runtime").is_file());
    assert!(directory.canonicalize().unwrap().starts_with(&staged));
    eprintln!("staged signed runtime {digest}");
}

#[test]
#[ignore = "internal subprocess entry"]
fn staged_owner_entry() {
    // 桥只传递实际持有的读端。先布置桌面专用 fd 3，再让异步运行时分配描述符。
    let fd = std::env::var("AREAL_TEST_OWNER_FD")
        .unwrap()
        .parse::<i32>()
        .unwrap();
    let in_cache = std::env::current_exe().unwrap().ends_with(EXE);
    if !in_cache && fd != 3 {
        assert_eq!(unsafe { libc::dup2(fd, 3) }, 3);
        assert_eq!(unsafe { libc::close(fd) }, 0);
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let options = crate::RunOptions::current().unwrap();
            if !in_cache {
                let digest = std::env::var("AREAL_TEST_SELECTED").unwrap();
                stage_host_launch(StageLaunch::Selected(digest)).unwrap();
                panic!("external launch did not exec");
            }
            assert!(
                stage_host_launch(prepare_staged_runtime(&options).await.unwrap())
                    .unwrap()
                    .is_none()
            );
            let generation = std::env::var("AREAL_TEST_OWNER_GENERATION")
                .unwrap()
                .parse()
                .unwrap();
            crate::run_desktop(options, uuid::Uuid::new_v4(), generation)
                .await
                .unwrap();
        });
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn staged_owner_authenticates_after_source_removal_and_exits_on_fd3_eof() {
    use std::{os::fd::AsRawFd, time::Duration};
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let home = base.join("home");
    let cache = home.join("runtime/stable");
    storage::private_dir(&cache).unwrap();
    storage::private_dir(&home).unwrap();
    let source = fixture(&base.join("origin"));
    let host = source.join("areal-core/bin/areal");
    // 不能把 Mach-O 原地写入已有的占位文件，避免复用 Darwin 的签名缓存。
    fs::remove_file(&host).unwrap();
    fs::copy(std::env::current_exe().unwrap(), &host).unwrap();
    let core = source.join("areal-core/manifest.json");
    let mut pins: serde_json::Value = serde_json::from_slice(&fs::read(&core).unwrap()).unwrap();
    pins["files"]["bin/areal"] = json!(storage::file_digest(&host).unwrap());
    fs::write(&core, serde_json::to_vec(&pins).unwrap()).unwrap();
    let c = stage(&cache, &source, env!("CARGO_PKG_VERSION"), |_| Ok(())).unwrap();
    let runtime = choose(&cache, &home, "stable", Some(&c), true).unwrap();
    fs::remove_dir_all(base.join("origin")).unwrap();
    let generation = uuid::Uuid::new_v4();
    let (reader, writer) = std::io::pipe().unwrap();
    let fd = reader.as_raw_fd();
    // 从缓存外的测试程序启动，经过原位 exec 后仍须能核对原子进程 PID。
    let mut cmd = areal_local_service::native_process::TrustedCommand::owned_host(
        &std::env::current_exe().unwrap(),
        fd,
    )
    .unwrap();
    cmd.args([
        "--exact",
        "staged_runtime::tests::staged_owner_entry",
        "--ignored",
        "--nocapture",
    ])
    .env_clear()
    .env("HOME", &base)
    .env("AREAL_HARNESS_SERVICE_HOME", &home)
    .env("AREAL_HARNESS_HOME", &home)
    .env("AREAL_TEST_OWNER_GENERATION", generation.to_string())
    .env("AREAL_TEST_SELECTED", &c.digest)
    .kill_on_drop(true);
    cmd.env("AREAL_TEST_OWNER_FD", fd.to_string());
    let mut child = cmd.spawn().await.unwrap();
    drop(cmd);
    drop(reader);
    drop(runtime);
    let client = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(c) = crate::Client::connect_at(home.clone()).await {
                break c;
            }
            if let Some(status) = child.try_wait().unwrap() {
                panic!("staged Host exited before discovery: {status}");
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let identity = client.identity();
    assert_eq!(identity.pid, child.id().unwrap());
    assert_eq!(identity.generation, generation.to_string());
    let auth: String = storage::read(&identity.auth_file).unwrap();
    for (versions, offer) in [(vec![1], false), (vec![1], true), (vec![2], true)] {
        let mut socket = tokio::io::BufReader::new(
            tokio::net::UnixStream::connect(&identity.socket_path)
                .await
                .unwrap(),
        );
        let caps = if offer {
            vec!["runtimeMetadataV1"]
        } else {
            vec![]
        };
        crate::wire::write(socket.get_mut(),&json!({"version":1,"id":"test","method":"hello","params":{"protocolVersions":versions,"authToken":auth,"capabilities":caps}})).await.unwrap();
        let reply = crate::wire::read(&mut socket).await.unwrap().unwrap();
        if versions == [2] {
            assert_eq!(reply["error"]["code"], "versionMismatch");
            continue;
        }
        let result = &reply["result"];
        assert_eq!(result["generation"], identity.generation);
        if offer {
            assert_eq!(result["bundleDigest"], c.digest);
            assert_eq!(result["stagedRuntime"], true);
            assert_eq!(result["runtimeVersion"], c.version);
            assert_eq!(result["executableDigest"], pins["files"]["bin/areal"]);
        } else {
            for key in ["bundleDigest", "runtimeVersion", "stagedRuntime"] {
                assert!(result.get(key).is_none());
            }
        }
    }
    drop(client);
    drop(writer);
    assert!(
        tokio::time::timeout(Duration::from_secs(15), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    crate::wait_released(&home, generation).await.unwrap();
    assert!(!home.join("host/auth-binding.json").exists());
}

#[test]
fn framework_links_are_sealed_and_each_cold_group_rejects_tampering() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let cache = base.join("cache");
    storage::private_dir(&cache).unwrap();
    let source = fixture(&base.join("source"));
    let framework = "browser/Browser.app/Contents/Frameworks/Test.framework/Versions";
    let versions = source.join(framework);
    fs::create_dir_all(versions.join("A")).unwrap();
    fs::write(versions.join("A/lib"), b"asset").unwrap();
    let link = versions.join("Current");
    for target in ["../Versions/A", "A\\lib", "missing", "/tmp"] {
        symlink(target, &link).unwrap();
        assert!(bundle::inspect(&source, "0.1.35").is_err());
        fs::remove_file(&link).unwrap();
    }
    symlink("A", &link).unwrap();
    let c = stage(&cache, &source, "0.1.35", |_| Ok(())).unwrap();
    let root = cache.join(&c.digest);
    let res = root.join(RES);
    let current = res.join(framework).join("Current");
    assert_eq!(fs::read_link(&current).unwrap(), Path::new("A"));
    fs::remove_file(&current).unwrap();
    symlink("./A", &current).unwrap();
    assert!(bundle::verify_group(&root, &c, "browser").is_err());
    assert!(bundle::verify(&root, &c).is_err());
    fs::remove_file(&current).unwrap();
    symlink("A", &current).unwrap();
    for (group, file) in [
        ("areal-core/bin/areal", "areal-core/bin/areal"),
        ("areal-core", "areal-core/libexec/areal/areal-runtime"),
        ("browser", "browser/node"),
        ("browser/manifest.json", "browser/manifest.json"),
        ("areal-relay", "areal-relay/src/host-runner.mjs"),
        ("web", "web/index.html"),
    ] {
        let path = res.join(file);
        bundle::verify_group(&root, &c, group).unwrap();
        let old = fs::read(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(&path, b"changed").unwrap();
        assert!(bundle::verify_group(&root, &c, group).is_err());
        fs::write(&path, old).unwrap();
    }
}

#[tokio::test]
async fn staging_busy_is_a_distinct_exit_and_preview_only_lists_dead_staging() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let cache = home.join("cache");
    storage::private_dir(&cache).unwrap();
    assert!(require_platform("linux").is_err());
    assert!(require_platform("macos").is_ok());
    assert!(
        register(&cache, &home, "unknown", &home.join(EXE))
            .await
            .unwrap_err()
            .to_string()
            .contains("invalid runtime channel")
    );
    let _lock = crate::service_run::acquire_host_lock(&home, false)
        .await
        .unwrap()
        .unwrap();
    let plan = register(&cache, &home, "stable", &home.join(EXE))
        .await
        .unwrap();
    assert_eq!(plan, StageLaunch::AlreadyRunning);
    assert_eq!(
        stage_host_launch(plan).unwrap().unwrap().code(),
        crate::HostExit::AlreadyRunning.code()
    );
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    let stale = "staging.2147483647.abc";
    fs::create_dir(cache.join(stale)).unwrap();
    fs::create_dir(cache.join(format!("staging.{}.xyz", std::process::id()))).unwrap();
    assert_eq!(runtime_gc_preview(&cache).unwrap(), [stale]);
    assert!(cache.join(stale).exists());
}

#[test]
fn clean_machine_rejects_unsigned_tampered_missing_and_revoked_distribution() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let source = fixture(&home.join("distribution"));
    let version = env!("CARGO_PKG_VERSION");
    assert!(bundle::inspect(&source, version).is_err());
    let root = source.parent().unwrap();
    let digest = seal_host_runtime(root, &signature::test_key())?;
    fs::write(root.join("manifest.sig"), [0u8; 64])?;
    assert!(bundle::inspect(&source, version).is_err());
    seal_host_runtime(root, &signature::test_key())?;
    let cache = home.join("runtime/stable");
    storage::private_dir(&cache)?;
    let candidate = bundle::stage(&cache, &source, bundle::inspect(&source, version)?)?;
    assert_eq!(candidate.digest, digest);
    let selected = choose(&cache, &home, "stable", Some(&candidate), true)?;
    let selector = fs::read(home.join(SELECTOR))?;
    assert!(lease_path(&cache, &home, &candidate).is_file());
    assert!(runtime_gc_preview(&cache)?.is_empty());
    for group in ["browser/node", "browser", "areal-relay", "web"] {
        bundle::verify_group(&selected.root, &candidate, group)?;
    }
    drop(selected);
    let revoked = cache.join("revoked").join(&digest);
    storage::private_dir(revoked.parent().unwrap())?;
    fs::write(&revoked, [])?;
    assert!(choose(&cache, &home, "stable", None, false).is_err());
    fs::remove_file(revoked)?;
    fs::remove_file(cache.join(&digest).join(EXE))?;
    assert!(choose(&cache, &home, "stable", None, false).is_err());
    assert_eq!(fs::read(home.join(SELECTOR))?, selector);
    Ok(())
}

#[test]
fn distribution_channel_defaults_to_build_version() {
    for (version, channel) in [("0.1.38-beta.1", "beta"), ("0.1.38", "stable")] {
        assert_eq!(default_channel(version), channel);
        channel_version(default_channel(version), version).unwrap();
    }
}
