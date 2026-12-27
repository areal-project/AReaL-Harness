use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    fs::OpenOptions,
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceInstallation {
    pub label: String,
    pub descriptor: PathBuf,
    pub executable: PathBuf,
    pub home: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    executable_version: Option<String>,
    descriptor_digest: String,
}
impl ServiceInstallation {
    pub fn status(home: &Path) -> Result<serde_json::Value> {
        let Some(installation) =
            storage::read_optional::<Self>(&home.join("host/service-install.json"))?
        else {
            return Ok(serde_json::json!({"installed":false}));
        };
        ensure!(
            installation.home == storage::canonical_pending(home)?,
            "service home mismatch"
        );
        installation.verify_descriptor()?;
        Ok(serde_json::json!({"installed":true,"label":installation.label}))
    }
    pub fn current() -> Result<Self> {
        let home = areal_local_service::home().context("resolve Host home for service manager")?;
        let user_home = std::env::home_dir().context("user home unavailable")?;
        let root = if cfg!(target_os = "macos") {
            user_home.join("Library/LaunchAgents")
        } else {
            std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| user_home.join(".config"))
                .join("systemd/user")
        };
        let executable = std::env::current_exe()
            .context("resolve service executable")?
            .canonicalize()?;
        Self::at(home, &root, &executable)
    }
    pub fn at(home: PathBuf, service_directory: &Path, executable: &Path) -> Result<Self> {
        let home = storage::canonical_pending(&home)
            .with_context(|| format!("resolve Host home {}", home.display()))?;
        let real = executable
            .canonicalize()
            .with_context(|| format!("resolve service executable {}", executable.display()))?;
        let keg = real
            .parent()
            .and_then(Path::parent)
            .and_then(areal_local_service::homebrew_keg);
        let brew_entry = keg.and_then(|keg| {
            let formula = keg.parent()?;
            let cellar = formula.parent()?;
            let name = formula.file_name()?;
            if name != "areal" && name != "areal-beta" {
                return None;
            }
            areal_local_service::cli_entries(&cellar.parent()?.join("opt").join(name))
                .into_iter()
                .find(|entry| entry.canonicalize().is_ok_and(|path| path == real))
        });
        let stable = brew_entry.unwrap_or_else(|| {
            real.ancestors()
                .skip(1)
                .flat_map(areal_local_service::cli_entries)
                .find(|path| path.is_symlink() && path.canonicalize().is_ok_and(|p| p == real))
                .unwrap_or_else(|| real.clone())
        });
        let label = format!(
            "org.areal.host.{}",
            &storage::digest(home.as_os_str().as_encoded_bytes())[..16]
        );
        let descriptor = storage::canonical_pending(service_directory)
            .with_context(|| format!("resolve service directory {}", service_directory.display()))?
            .join(format!(
                "{label}.{}",
                if cfg!(target_os = "macos") {
                    "plist"
                } else {
                    "service"
                }
            ));
        let mut installation = Self {
            label,
            descriptor,
            executable: stable,
            home,
            executable_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            descriptor_digest: String::new(),
        };
        installation.descriptor_digest = storage::digest(installation.contents()?.as_bytes());
        Ok(installation)
    }
    pub fn contents(&self) -> Result<String> {
        let exe = self
            .executable
            .to_str()
            .context("non-UTF-8 service executable")?;
        let home = self.home.to_str().context("non-UTF-8 service home")?;
        ensure!(
            !exe.contains(['\n', '\r', '\0']) && !home.contains(['\n', '\r', '\0']),
            "invalid service path"
        );
        let log = self.home.join("host-service.log");
        if cfg!(target_os = "macos") {
            let xml = |s: &str| {
                s.replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
                    .replace('"', "&quot;")
                    .replace('\'', "&apos;")
            };
            return Ok(format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>{}</string>\n<key>ProgramArguments</key><array><string>{}</string><string>host</string><string>run</string><string>--managed</string></array>\n<key>EnvironmentVariables</key><dict><key>AREAL_HARNESS_HOME</key><string>{}</string><key>AREAL_HARNESS_SERVICE_HOME</key><string>{}</string><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string></dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>ThrottleInterval</key><integer>1</integer>\n<key>StandardOutPath</key><string>{}</string><key>StandardErrorPath</key><string>{}</string>\n</dict></plist>\n",
                xml(&self.label),
                xml(exe),
                xml(home),
                xml(home),
                xml(&log.to_string_lossy()),
                xml(&log.to_string_lossy())
            ));
        }
        let quote = |s: &str| {
            format!(
                "\"{}\"",
                s.replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace('%', "%%")
                    .replace('$', "$$")
            )
        };
        Ok(format!(
            "[Unit]\nDescription=AReaL shared Host\nStartLimitIntervalSec=0\n\n[Service]\nType=simple\nExecStart={} host run --managed\nEnvironment={}\nEnvironment={}\nEnvironment=PATH=/usr/bin:/bin:/usr/sbin:/sbin\nRestart=on-failure\nRestartSec=1\nRestartPreventExitStatus=73\n\n[Install]\nWantedBy=default.target\n",
            quote(exe),
            quote(&format!("AREAL_HARNESS_HOME={home}")).replace("$$", "$"),
            quote(&format!("AREAL_HARNESS_SERVICE_HOME={home}")).replace("$$", "$")
        ))
    }
    pub fn install(&self) -> Result<()> {
        storage::private_dir(&self.home)
            .with_context(|| format!("check Host home {}", self.home.display()))?;
        let host_dir = self.home.join("host");
        storage::private_dir(&host_dir)
            .with_context(|| format!("check Host directory {}", host_dir.display()))?;
        self.ensure_no_downgrade(env!("CARGO_PKG_VERSION"))?;
        let lock_path = self.home.join("host.lock");
        let lock = storage::open_private(&lock_path, true)
            .with_context(|| format!("open Host lock {}", lock_path.display()))?;
        lock.try_lock_exclusive()
            .context("Host is running; explicitly stop it before installing a system service")?;
        // 锁内重新核对，避免检查后另一个安装者发布了更高版本。
        self.ensure_no_downgrade(env!("CARGO_PKG_VERSION"))?;
        // 锁内按 2 MiB × 3 预检并轮转托管服务日志；拒绝符号链接且不静默忽略失败。
        storage::open_rotating_log(&self.home.join("host-service.log"), 2 * 1024 * 1024, 3)?;
        let directory = self
            .descriptor
            .parent()
            .context("missing service directory")?;
        std::fs::create_dir_all(directory)
            .with_context(|| format!("create service directory {}", directory.display()))?;
        let meta = std::fs::symlink_metadata(directory)
            .with_context(|| format!("inspect service directory {}", directory.display()))?;
        ensure!(
            meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
            "service directory must be owned by this user and not writable by others"
        );
        let record_path = host_dir.join("service-install.json");
        let existing: Option<Self> = storage::read_optional(&record_path).with_context(|| {
            format!("read service installation record {}", record_path.display())
        })?;
        if std::fs::symlink_metadata(&self.descriptor).is_ok() {
            let previous = existing
                .as_ref()
                .context("unowned service descriptor exists")?;
            previous.verify_descriptor()?;
            ensure!(
                previous.descriptor == self.descriptor
                    && previous.label == self.label
                    && previous.home == self.home,
                "service installation identity changed"
            );
        }
        if let Some(previous) = &existing {
            ensure!(
                previous.descriptor_digest == self.descriptor_digest,
                "stop and uninstall the existing service before changing its launch settings"
            );
        }
        let domain = format!("gui/{}", unsafe { libc::geteuid() });
        let loaded = cfg!(target_os = "macos")
            && Command::new("/bin/launchctl")
                .args(["print", &format!("{domain}/{}", self.label)])
                .output()
                .with_context(|| format!("run launchctl print for {domain}/{}", self.label))?
                .status
                .success();
        ensure!(
            !loaded || existing.is_some(),
            "an unowned service is already registered under this label"
        );
        self.publish_descriptor(directory)?;
        storage::write(&record_path, self).with_context(|| {
            format!(
                "write service installation record {}",
                record_path.display()
            )
        })?;
        drop(lock);
        if cfg!(target_os = "macos") {
            if !loaded {
                checked(
                    Command::new("/bin/launchctl")
                        .args(["bootstrap", &domain])
                        .arg(&self.descriptor),
                )?;
            }
        } else {
            checked(Command::new("/usr/bin/systemctl").args(["--user", "daemon-reload"]))?;
            checked(
                Command::new("/usr/bin/systemctl")
                    .args(["--user", "enable", "--now"])
                    .arg(&self.descriptor),
            )?;
        }
        Ok(())
    }
    fn ensure_no_downgrade(&self, candidate: &str) -> Result<()> {
        let check = |installed: &str| -> Result<()> {
            ensure!(
                crate::server::updates::compare_versions(candidate, installed)?
                    != std::cmp::Ordering::Less,
                "refusing Host downgrade from {installed} to {candidate}; use the newer Host/CLI to manage this home"
            );
            Ok(())
        };
        if let Some(identity) = storage::read_optional::<crate::auth_binding::Binding>(
            &self.home.join("host/auth-binding.json"),
        )? {
            check(&identity.identity.executable_version)?;
        }
        if let Some(previous) =
            storage::read_optional::<Self>(&self.home.join("host/service-install.json"))?
        {
            if let Some(version) = &previous.executable_version {
                check(version)?;
            } else {
                // 旧记录没有版本字段；只查询已验证的原安装，不猜测版本或放行覆盖。
                previous.verify_descriptor()?;
                let output = Command::new(&previous.executable).arg("--version").output()
                    .context("cannot determine installed Host version; use its CLI to manage the service")?;
                ensure!(
                    output.status.success(),
                    "cannot determine installed Host version; refusing service replacement"
                );
                let output = std::str::from_utf8(&output.stdout)?.trim();
                check(areal_local_service::cli_version(output).context(
                    "invalid installed Host version output; refusing service replacement",
                )?)?;
            }
        }
        Ok(())
    }
    fn publish_descriptor(&self, directory: &Path) -> Result<()> {
        let temporary = directory.join(format!(".{}.tmp", self.label));
        let contents = self.contents()?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&temporary)
            .with_context(|| format!("create temporary service descriptor {}; inspect any existing file before removing it", temporary.display()))?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.mode() & 0o077 == 0
                && meta.nlink() == 1,
            "invalid temporary service descriptor {}; inspect it before removing it",
            temporary.display()
        );
        file.write_all(contents.as_bytes())
            .with_context(|| format!("write temporary service descriptor {}; inspect any remaining file before removing it", temporary.display()))?;
        file.sync_all()
            .with_context(|| format!("sync temporary service descriptor {}; inspect any remaining file before removing it", temporary.display()))?;
        std::fs::rename(&temporary, &self.descriptor)
            .with_context(|| format!("publish temporary service descriptor {}; inspect any remaining file before removing it", temporary.display()))?;
        Ok(())
    }
    pub async fn start_installed(home: &Path) -> Result<bool> {
        let Some(installation) =
            storage::read_optional::<Self>(&home.join("host/service-install.json"))?
        else {
            return Ok(false);
        };
        ensure!(
            installation.home == storage::canonical_pending(home)?,
            "service home mismatch"
        );
        installation.verify_descriptor()?;
        if let Ok(client) = crate::Client::connect_at(home.to_owned()).await {
            ensure!(
                crate::service_run::ServiceRun::is_managed_process(home, client.identity().pid)?,
                "running Host is not managed; explicitly stop it before starting the installed service"
            );
            return Ok(true);
        }
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        lock.try_lock_exclusive().context(
            "Host startup is unresolved; check its original identity before starting the service",
        )?;
        crate::service_run::ServiceRun::acknowledge_start(home)?;
        drop(lock);
        if cfg!(target_os = "macos") {
            let domain = format!("gui/{}", unsafe { libc::geteuid() });
            let target = format!("{domain}/{}", installation.label);
            if !Command::new("/bin/launchctl")
                .args(["print", &target])
                .output()?
                .status
                .success()
            {
                checked(
                    Command::new("/bin/launchctl")
                        .args(["bootstrap", &domain])
                        .arg(&installation.descriptor),
                )?;
            }
            checked(Command::new("/bin/launchctl").args(["kickstart", &target]))?;
        } else {
            checked(
                Command::new("/usr/bin/systemctl")
                    .args(["--user", "start"])
                    .arg(
                        installation
                            .descriptor
                            .file_name()
                            .context("missing unit name")?,
                    ),
            )?;
        }
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            if let Ok(client) = crate::Client::connect_at(home.to_owned()).await {
                ensure!(
                    crate::service_run::ServiceRun::is_managed_process(
                        home,
                        client.identity().pid
                    )?,
                    "service start reached an unmanaged Host; registration retained for inspection"
                );
                return Ok(true);
            }
            ensure!(
                tokio::time::Instant::now() < deadline,
                "installed service startup remains unavailable; check its saved state and service manager"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
    fn verify_descriptor(&self) -> Result<()> {
        use std::io::Read;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(&self.descriptor)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
            "invalid owned service descriptor"
        );
        let mut bytes = Vec::new();
        file.take(256 * 1024 + 1).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= 256 * 1024 && storage::digest(&bytes) == self.descriptor_digest,
            "service descriptor changed since installation"
        );
        Ok(())
    }
    pub async fn uninstall(home: &Path) -> Result<Option<Self>> {
        Self::uninstall_mode(home, false).await
    }
    pub async fn uninstall_stopped(home: &Path) -> Result<Option<Self>> {
        Self::uninstall_mode(home, true).await
    }
    async fn uninstall_mode(home: &Path, stopped_only: bool) -> Result<Option<Self>> {
        let path = home.join("host/service-install.json");
        let Some(installation) = storage::read_optional::<Self>(&path)? else {
            return Ok(None);
        };
        ensure!(
            installation.home == storage::canonical_pending(home)?,
            "service home mismatch"
        );
        installation.verify_descriptor()?;
        if let Ok(client) = crate::Client::connect_at(home.to_owned()).await {
            ensure!(
                !stopped_only,
                "Host is running again; service removal requires the original confirmed stop and never submits a new stop"
            );
            let request = uuid::Uuid::new_v4().to_string();
            let receipt = client
                .stop(
                    &request,
                    &client.identity().generation,
                    crate::StopStrategy::IfIdle,
                )
                .await
                .with_context(|| {
                    format!("service removal stop {request} needs its original operation lookup")
                })?;
            ensure!(
                receipt["state"] == "completed",
                "service removal stopped at original operation {request}: {}",
                receipt["state"]
            );
        }
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            match lock.try_lock_exclusive() {
                Ok(()) => break,
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await
                }
                Err(e) => {
                    return Err(e)
                        .context("Host has not finished stopping; service registration retained");
                }
            }
        }
        if cfg!(target_os = "macos") {
            let domain = format!("gui/{}", unsafe { libc::geteuid() });
            if Command::new("/bin/launchctl")
                .args(["print", &format!("{domain}/{}", installation.label)])
                .output()?
                .status
                .success()
            {
                checked(
                    Command::new("/bin/launchctl")
                        .args(["bootout", &domain])
                        .arg(&installation.descriptor),
                )?;
            }
        } else {
            checked(
                Command::new("/usr/bin/systemctl")
                    .args(["--user", "disable", "--now"])
                    .arg(
                        installation
                            .descriptor
                            .file_name()
                            .context("missing unit name")?,
                    ),
            )?;
        }
        std::fs::remove_file(&installation.descriptor)?;
        if cfg!(target_os = "linux") {
            checked(Command::new("/usr/bin/systemctl").args(["--user", "daemon-reload"]))?;
        }
        std::fs::remove_file(path)?;
        Ok(Some(installation))
    }
}
fn checked(command: &mut Command) -> Result<()> {
    let output = command.output()?;
    ensure!(
        output.status.success(),
        "service manager failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn service_install_rejects_newer_records_before_publishing_or_contacting_manager() {
        let root = tempfile::tempdir().unwrap();
        let service = ServiceInstallation::at(
            root.path().join("home"),
            &root.path().join("agents"),
            &std::env::current_exe().unwrap(),
        )
        .unwrap();
        storage::private_dir(&service.home).unwrap();
        storage::private_dir(&service.home.join("host")).unwrap();
        let record = service.home.join("host/service-install.json");
        let mut previous = service.clone();
        previous.executable_version = Some("9.0.0".into());
        storage::write(&record, &previous).unwrap();
        let before = std::fs::read(&record).unwrap();
        let error = service.install().unwrap_err().to_string();
        assert!(
            error.contains("refusing Host downgrade from 9.0.0"),
            "{error}"
        );
        assert_eq!(std::fs::read(&record).unwrap(), before);
        assert!(!service.descriptor.parent().unwrap().exists());
        std::fs::remove_file(&record).unwrap();
        let identity = crate::HostIdentity {
            version: crate::VERSION,
            host_id: "fixture-host".into(),
            generation: "fixture-generation".into(),
            socket_path: service.home.join("host/host.sock"),
            auth_file: service.home.join("host/auth.json"),
            pid: std::process::id(),
            executable_version: "9.0.0".into(),
            executable_digest: None,
        };
        let mut stale = identity.clone();
        stale.executable_version = "0.1.0".into();
        storage::write(&service.home.join("host/host.json"), &stale).unwrap();
        let lock = storage::open_private(&service.home.join("host.lock"), true).unwrap();
        storage::write(
            &service.home.join("host/auth-binding.json"),
            &crate::auth_binding::Binding::new(&identity, &lock, "fixture").unwrap(),
        )
        .unwrap();
        assert!(
            service
                .install()
                .unwrap_err()
                .to_string()
                .contains("refusing Host downgrade")
        );
        assert!(!service.descriptor.parent().unwrap().exists());
    }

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
    fn service_version_guard_accepts_upgrades_and_rejects_beta_downgrades() {
        let root = tempfile::tempdir().unwrap();
        let service = ServiceInstallation::at(
            root.path().join("home"),
            &root.path().join("agents"),
            &std::env::current_exe().unwrap(),
        )
        .unwrap();
        storage::private_dir(&service.home).unwrap();
        storage::private_dir(&service.home.join("host")).unwrap();
        let versions = ["0.1.8", "0.1.18", "0.1.19-beta.1", "0.1.19"];
        for (i, installed) in versions.iter().enumerate() {
            let mut previous = service.clone();
            previous.executable_version = Some((*installed).into());
            storage::write(&service.home.join("host/service-install.json"), &previous).unwrap();
            for (j, candidate) in versions.iter().enumerate() {
                assert_eq!(
                    service.ensure_no_downgrade(candidate).is_ok(),
                    j >= i,
                    "{installed} -> {candidate}"
                );
            }
        }
    }

    #[test]
    fn service_legacy_record_queries_its_verified_installation_before_replacement() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let executable = root.path().join("areal");
        std::fs::write(&executable, "#!/bin/sh\nprintf 'areal 0.1.19\\n'\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut previous = ServiceInstallation::at(
            root.path().join("home"),
            &root.path().join("agents"),
            &executable,
        )
        .unwrap();
        previous.executable_version = None;
        storage::private_dir(&previous.home).unwrap();
        storage::private_dir(&previous.home.join("host")).unwrap();
        std::fs::create_dir(previous.descriptor.parent().unwrap()).unwrap();
        previous
            .publish_descriptor(previous.descriptor.parent().unwrap())
            .unwrap();
        storage::write(&previous.home.join("host/service-install.json"), &previous).unwrap();
        assert!(
            previous
                .ensure_no_downgrade("0.1.18")
                .unwrap_err()
                .to_string()
                .contains("refusing Host downgrade")
        );
        previous.ensure_no_downgrade("0.1.19").unwrap();
        previous.ensure_no_downgrade("0.1.20").unwrap();
        std::fs::write(&executable, "#!/bin/sh\nprintf 'areal-harness 0.1.19\\n'\n").unwrap();
        previous.ensure_no_downgrade("0.1.19").unwrap();
        std::fs::write(executable, "#!/bin/sh\nexit 1\n").unwrap();
        assert!(previous.ensure_no_downgrade("0.1.20").is_err());
    }

    #[test]
    fn descriptor_temporary_file_rejects_existing_entries() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("agents");
        std::fs::create_dir(&directory).unwrap();
        let service = ServiceInstallation::at(
            root.path().join("home"),
            &directory,
            &std::env::current_exe().unwrap(),
        )
        .unwrap();
        let temporary = directory.join(format!(".{}.tmp", service.label));
        std::fs::write(&temporary, "unknown trailing data").unwrap();
        assert!(service.publish_descriptor(&directory).is_err());
        assert_eq!(
            std::fs::read_to_string(&temporary).unwrap(),
            "unknown trailing data"
        );
        std::fs::remove_file(&temporary).unwrap();
        service.publish_descriptor(&directory).unwrap();
        assert_eq!(
            std::fs::read_to_string(&service.descriptor).unwrap(),
            service.contents().unwrap()
        );
        assert!(!temporary.exists());
        service.publish_descriptor(&directory).unwrap();
        assert_eq!(
            std::fs::read_to_string(&service.descriptor).unwrap(),
            service.contents().unwrap()
        );
        symlink(&service.descriptor, &temporary).unwrap();
        assert!(service.publish_descriptor(&directory).is_err());
        std::fs::remove_file(&temporary).unwrap();
        std::fs::hard_link(&service.descriptor, &temporary).unwrap();
        assert!(service.publish_descriptor(&directory).is_err());
        std::fs::remove_file(&temporary).unwrap();
        std::fs::remove_file(&service.descriptor).unwrap();
        std::fs::create_dir(&service.descriptor).unwrap();
        assert!(service.publish_descriptor(&directory).is_err());
        assert_eq!(
            std::fs::read_to_string(&temporary).unwrap(),
            service.contents().unwrap()
        );
        std::fs::remove_dir(&service.descriptor).unwrap();
        assert!(service.publish_descriptor(&directory).is_err());
        std::fs::remove_file(&temporary).unwrap();
        service.publish_descriptor(&directory).unwrap();
        assert!(!temporary.exists());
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
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires explicit approval for the exact isolated launchd label and paths"]
    async fn isolated_launchd_service_preserves_stop_and_explicit_managed_restart() {
        let root = PathBuf::from(
            std::env::var_os("AREAL_HOST_SERVICE_VERIFY_ROOT")
                .expect("set the approved isolated root"),
        )
        .canonicalize()
        .unwrap();
        assert!(root.starts_with("/private/tmp"));
        let executable = PathBuf::from(
            std::env::var_os("AREAL_HOST_SERVICE_VERIFY_BINARY")
                .expect("set the approved immutable executable"),
        )
        .canonicalize()
        .unwrap();
        let home = root.join("home");
        assert!(
            !home.exists(),
            "use a fresh approved home, retaining all earlier attempts"
        );
        let installation =
            ServiceInstallation::at(home.clone(), &root.join("agents"), &executable).unwrap();
        let mut evidence = serde_json::json!({"installation":installation,"checks":[],"receipts":[],"passed":false});
        let evidence_path = root.join("result.json");
        std::fs::write(
            &evidence_path,
            serde_json::to_vec_pretty(&evidence).unwrap(),
        )
        .unwrap();
        use futures_util::FutureExt;
        let case = async {
            installation.install().unwrap();
            let first = wait_managed(&home).await;
            let first_identity = first.identity().clone();
            assert!(
                installation
                    .install()
                    .unwrap_err()
                    .to_string()
                    .contains("Host is running")
            );
            evidence["checks"].as_array_mut().unwrap().push(serde_json::json!({"name":"manager starts real Host; active install refused","identity":first_identity}));
            std::fs::write(
                &evidence_path,
                serde_json::to_vec_pretty(&evidence).unwrap(),
            )
            .unwrap();
            let original = uuid::Uuid::new_v4().to_string();
            evidence["pendingStop"] = serde_json::json!({"requestId":original,"hostId":first_identity.host_id,"generation":first_identity.generation});
            std::fs::write(
                &evidence_path,
                serde_json::to_vec_pretty(&evidence).unwrap(),
            )
            .unwrap();
            let stop = first
                .stop(
                    &original,
                    &first_identity.generation,
                    crate::StopStrategy::IfIdle,
                )
                .await
                .unwrap();
            evidence["receipts"]
                .as_array_mut()
                .unwrap()
                .push(stop.clone());
            std::fs::write(
                &evidence_path,
                serde_json::to_vec_pretty(&evidence).unwrap(),
            )
            .unwrap();
            assert_eq!(stop["state"], "completed");
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            while home.join("host/auth-binding.json").exists() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "Host binding remains after completed stop"
                );
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            let target = format!("gui/{}/{}", unsafe { libc::geteuid() }, installation.label);
            checked(Command::new("/bin/launchctl").args(["kickstart", &target])).unwrap();
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            assert!(crate::Client::connect_at(home.clone()).await.is_err());
            assert_eq!(
                crate::operation_offline(&home, &original).unwrap().unwrap(),
                stop
            );
            assert_eq!(
                crate::offline_service_status(&home).unwrap()["stopIntent"],
                true
            );
            evidence["checks"].as_array_mut().unwrap().push(serde_json::json!({"name":"passive manager launch preserves original completed stop","requestId":original}));
            assert!(ServiceInstallation::start_installed(&home).await.unwrap());
            let second = wait_managed(&home).await;
            assert_eq!(second.identity().host_id, first_identity.host_id);
            assert_ne!(second.identity().generation, first_identity.generation);
            evidence["checks"].as_array_mut().unwrap().push(serde_json::json!({"name":"explicit start restarts installed manager with stable identity","identity":second.identity()}));
            let final_request = uuid::Uuid::new_v4().to_string();
            evidence["pendingStop"] = serde_json::json!({"requestId":final_request,"hostId":second.identity().host_id,"generation":second.identity().generation});
            std::fs::write(
                &evidence_path,
                serde_json::to_vec_pretty(&evidence).unwrap(),
            )
            .unwrap();
            let final_stop = second
                .stop(
                    &final_request,
                    &second.identity().generation,
                    crate::StopStrategy::IfIdle,
                )
                .await
                .unwrap();
            evidence["receipts"]
                .as_array_mut()
                .unwrap()
                .push(final_stop.clone());
            std::fs::write(
                &evidence_path,
                serde_json::to_vec_pretty(&evidence).unwrap(),
            )
            .unwrap();
            assert_eq!(final_stop["state"], "completed");
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            while home.join("host/auth-binding.json").exists() {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "final Host stop is not complete"
                );
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            ServiceInstallation::uninstall(&home).await.unwrap();
            assert!(!installation.descriptor.exists());
            assert!(!home.join("host/service-install.json").exists());
            assert_eq!(
                storage::read::<String>(&home.join("host/identity.json")).unwrap(),
                first_identity.host_id
            );
            assert_eq!(
                crate::operation_offline(&home, &original).unwrap().unwrap(),
                stop
            );
            assert!(
                !Command::new("/bin/launchctl")
                    .args(["print", &target])
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
            evidence["checks"].as_array_mut().unwrap().push(serde_json::json!({"name":"uninstall drains Host and removes only exact manager registration; identity and original receipt retained"}));
            evidence["passed"] = serde_json::json!(true);
        };
        let outcome = std::panic::AssertUnwindSafe(case).catch_unwind().await;
        let cleanup = async {
            if !home.join("host/service-install.json").exists() {
                return Ok::<_, anyhow::Error>(());
            }
            let reference = &evidence["pendingStop"];
            let request = reference["requestId"]
                .as_str()
                .context("no recorded stop; cleanup requires an explicit new intent")?;
            let operation = match crate::Client::connect_at(home.clone()).await {
                Ok(client) => client.operation(request).await?,
                Err(_) => crate::operation_offline(&home, request)?,
            }
            .context("original stop outcome is unknown; retain service registration")?;
            ensure!(
                operation["requestId"] == reference["requestId"]
                    && operation["hostId"] == reference["hostId"]
                    && operation["generation"] == reference["generation"]
                    && operation["state"] == "completed",
                "original stop is not confirmed completed; retain service registration"
            );
            ensure!(
                crate::Client::connect_at(home.clone()).await.is_err(),
                "a Host is still live; no new cleanup stop will be submitted"
            );
            let lock = storage::open_private(&home.join("host.lock"), false)?;
            lock.try_lock_exclusive()
                .context("original Host has not released its lock")?;
            drop(lock);
            ServiceInstallation::uninstall(&home).await?;
            Ok(())
        }
        .await;
        evidence["cleanup"] = match &cleanup {
            Ok(_) => serde_json::json!({"completed":true}),
            Err(error) => {
                serde_json::json!({"completed":false,"cleanupRequired":true,"reference":evidence["pendingStop"],"error":format!("{error:#}")})
            }
        };
        if cleanup.is_err() {
            evidence["passed"] = serde_json::json!(false);
        }
        std::fs::write(
            &evidence_path,
            serde_json::to_vec_pretty(&evidence).unwrap(),
        )
        .unwrap();
        if let Err(error) = outcome {
            std::panic::resume_unwind(error);
        }
        cleanup.unwrap();
    }
    #[cfg(target_os = "macos")]
    async fn wait_managed(home: &Path) -> crate::Client {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            if let Ok(client) = crate::Client::connect_at(home.to_owned()).await {
                assert!(
                    crate::service_run::ServiceRun::is_managed_process(home, client.identity().pid)
                        .unwrap()
                );
                return client;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "managed Host startup timed out"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
}
