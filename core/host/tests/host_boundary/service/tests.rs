use areal_host::ServiceInstallation;
use areal_local_service::storage;
use std::{os::unix::fs::symlink, process::Command};

#[test]
fn service_install_rejects_symlinked_host_service_log() {
    let root = tempfile::tempdir().unwrap();
    let service = ServiceInstallation::at(
        root.path().join("home"),
        &root.path().join("agents"),
        &std::env::current_exe().unwrap(),
    )
    .unwrap();
    storage::private_dir(&service.home).unwrap();
    let outside = root.path().join("outside.log");
    std::fs::write(&outside, b"keep-me").unwrap();
    std::os::unix::fs::symlink(&outside, service.home.join("host-service.log")).unwrap();
    assert!(service.install().is_err());
    assert!(!service.descriptor.exists());
}

#[test]
fn homebrew_services_use_opt_for_both_keg_layouts() {
    let root = tempfile::tempdir().unwrap();
    let prefix = root.path().canonicalize().unwrap();
    for (formula, relative, entry) in [
        ("areal", "libexec/bin/areal", "bin/areal-harness"),
        ("areal-beta", "bin/areal", "bin/areal"),
    ] {
        let keg = prefix.join("Cellar").join(formula).join("1.0");
        let exe = keg.join(relative);
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "fixture").unwrap();
        if relative != entry {
            std::fs::create_dir(keg.join("bin")).unwrap();
            symlink(&exe, keg.join(entry)).unwrap();
        }
        let opt = prefix.join("opt").join(formula);
        std::fs::create_dir_all(opt.parent().unwrap()).unwrap();
        symlink(&keg, &opt).unwrap();
        let service =
            ServiceInstallation::at(prefix.join("home"), &prefix.join("agents"), &exe).unwrap();
        assert_eq!(service.executable, opt.join(entry));
    }
}

#[test]
fn installed_stable_entry_survives_a_version_symlink_switch() {
    let root = tempfile::tempdir().unwrap();
    let prefix = root
        .path()
        .canonicalize()
        .unwrap()
        .join("prefix & installer");
    let version_one = prefix.join("lib/areal/first/bin");
    let version_two = prefix.join("lib/areal/second/bin");
    std::fs::create_dir_all(&version_one).unwrap();
    std::fs::create_dir_all(&version_two).unwrap();
    std::fs::create_dir_all(prefix.join("bin")).unwrap();
    std::fs::write(version_one.join("areal"), "first").unwrap();
    std::fs::write(version_two.join("areal"), "second").unwrap();
    let old = prefix.join("bin/areal");
    symlink(version_one.join("areal"), &old).unwrap();
    let original =
        ServiceInstallation::at(root.path().join("home"), &root.path().join("agents"), &old)
            .unwrap();
    assert_eq!(original.executable, old);
    let stable = prefix.join("bin/areal-harness");
    symlink(version_one.join("areal"), &stable).unwrap();
    let service = ServiceInstallation::at(
        root.path().join("home"),
        &root.path().join("agents"),
        &version_one.join("areal"),
    )
    .unwrap();
    assert_eq!(service.executable, stable);
    let descriptor = service.contents().unwrap();
    std::fs::remove_file(&stable).unwrap();
    symlink(version_two.join("areal"), &stable).unwrap();
    assert_eq!(
        std::fs::read_to_string(&service.executable).unwrap(),
        "second"
    );
    assert_eq!(service.contents().unwrap(), descriptor);
    if cfg!(target_os = "macos") {
        let path = root.path().join("service.plist");
        std::fs::write(&path, descriptor).unwrap();
        assert!(
            Command::new("/usr/bin/plutil")
                .arg("-lint")
                .arg(&path)
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    assert!(!root.path().join("agents").exists());
    assert!(!root.path().join("home").exists());
}
