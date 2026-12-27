//! 仅从同一 Host 发行目录或 Host 已验证的运行时启动固定的浏览器部署，客户端不提供路径、密钥或套接字。
use super::*;
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};
pub(super) fn sibling(executable: &Path) -> Result<Option<PathBuf>> {
    sibling_in(executable, crate::staged_runtime::resources().as_deref())
}

fn sibling_in(executable: &Path, staged: Option<&Path>) -> Result<Option<PathBuf>> {
    let Some(root) = executable.ancestors().nth(3) else {
        return Ok(None);
    };
    let bundle = if executable.ends_with("payload/areal-core/bin/areal") {
        root.join("browser")
    } else if executable.ends_with("Contents/Resources/areal-core/bin/areal") {
        root.join("areal-browser")
    } else {
        return Ok(None);
    };
    if !runtime_store::exists(&bundle)? {
        return Ok(None);
    }
    // 暂存目录必须属于当前激活的发行包，不能回退到应用内的自带清单。
    match staged {
        Some(active) => ensure!(bundle == active.join("browser"), "FORBIDDEN"),
        None => {
            ensure!(
                bundle.ends_with("Contents/Resources/areal-browser"),
                "FORBIDDEN"
            );
            let metadata = bundle.symlink_metadata()?;
            ensure!(
                (metadata.uid() == unsafe { libc::geteuid() } || metadata.uid() == 0)
                    && metadata.mode() & 0o022 == 0,
                "FORBIDDEN"
            );
        }
    }
    ensure!(
        bundle.is_dir() && bundle.canonicalize()? == bundle,
        "FORBIDDEN"
    );
    Ok(Some(bundle))
}

fn verify_sibling(
    executable: &Path,
    bundle: &Path,
    staged: Option<&Path>,
    verify_group: impl FnOnce(&str) -> Result<()>,
) -> Result<()> {
    ensure!(
        sibling_in(executable, staged)?.as_deref() == Some(bundle),
        "FORBIDDEN"
    );
    if staged.is_some() {
        verify_group("browser")?;
    }
    Ok(())
}

pub(super) struct Bundled {
    lease: RefCell<Option<runtime_store::Lease>>,
    verified: RefCell<VerifiedBinaries>,
    _directory: tempfile::TempDir,
    child: RefCell<Option<Child>>,
    stderr: crash_tail::CrashTail,
    authority: String,
    version: Option<String>,
    workspaces: RefCell<BTreeMap<String, PathBuf>>,
}
pub(super) fn read_bundle_version(bundle: &std::path::Path, manifest: &Value) -> Option<String> {
    if let Ok(raw) = runtime_store::tree::read(&bundle.join("versions.json"), 4096)
        && let Ok(versions) = serde_json::from_slice::<Value>(&raw)
        && let Some(version) = versions["browserVersion"]
            .as_str()
            .filter(|v| !v.is_empty())
    {
        return Some(version.to_owned());
    }
    manifest["version"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}
impl Bundled {
    pub fn launch(
        host: &Host,
        bundle: PathBuf,
        mut lease: Option<runtime_store::Lease>,
    ) -> Result<(Self, PathBuf, Uuid)> {
        // 先核对清单自身，下面逐项验证清单固定的五个入口，避免同步重扫整个 Chromium。
        if lease.is_none() {
            verify_sibling(
                &host.browsers().executable()?,
                &bundle,
                crate::staged_runtime::resources().as_deref(),
                crate::staged_runtime::verify_group,
            )?;
        }
        ensure!(bundle.canonicalize()? == bundle, "FORBIDDEN");
        let mut manifest: Value = serde_json::from_slice(&runtime_store::tree::read(
            &bundle.join("manifest.json"),
            16384,
        )?)?;
        if let Some(lease) = &lease {
            ensure!(manifest == lease.pins, "FORBIDDEN");
        }
        let version = read_bundle_version(&bundle, &manifest);
        let mut verified = lease
            .as_mut()
            .map(|lease| std::mem::take(&mut lease.verified))
            .unwrap_or_default();
        for key in ["runtime", "node", "provider", "chromium", "worker"] {
            let pin = &mut manifest[key];
            let path = bundle.join(pin["path"].as_str().context("FORBIDDEN")?);
            ensure!(path.starts_with(&bundle), "FORBIDDEN");
            verified.verify(
                &path,
                pin["sha256"].as_str().context("FORBIDDEN")?,
                &path.symlink_metadata()?,
            )?;
            pin["path"] = json!(path);
        }
        let scratch = host.home.join("browser");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&scratch)?;
        let metadata = scratch.symlink_metadata()?;
        ensure!(
            metadata.is_dir()
                && metadata.uid() == unsafe { libc::geteuid() }
                && metadata.mode() & 0o077 == 0,
            "FORBIDDEN"
        );
        let directory = tempfile::Builder::new()
            .prefix("areal-browser-")
            .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .tempdir_in("/tmp")?;
        let root = directory.path().canonicalize()?;
        let generation = Uuid::new_v4();
        let authority = uuid();
        manifest["socket"] = json!(root.join("browser-provider.sock"));
        manifest["hostId"] = json!(host.identity.host_id);
        manifest["hostGeneration"] = json!(host.identity.generation);
        manifest["generation"] = json!(generation);
        manifest["scratch"] = json!(scratch.canonicalize()?);
        manifest["binding"] = json!(host.home.join("host/web-bind.json"));
        manifest["authority"] = json!(authority);
        let mut node = Command::new(manifest["node"]["path"].as_str().context("FORBIDDEN")?);
        if lease.is_some() {
            node.args(["--permission", "--allow-child-process"])
                .arg(format!("--allow-fs-read={}", bundle.display()))
                .arg(format!(
                    "--allow-fs-read={}",
                    host.home.join("host/web-bind.json").display()
                ))
                .arg(format!("--allow-fs-read={}", root.display()))
                .arg(format!("--allow-fs-write={}", root.display()));
        }
        let mut child = node
            .arg("--no-global-search-paths")
            .arg(manifest["provider"]["path"].as_str().context("FORBIDDEN")?)
            .env_clear()
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .inspect_err(|_| crash_tail::startup_failed())?;
        if let Some(lease) = &mut lease {
            lease.spawned();
        }
        let stderr = match crash_tail::CrashTail::drain(child.stderr.take().expect("piped stderr"))
        {
            Ok(stderr) => stderr,
            Err(error) => {
                let _ = child.kill();
                if child.wait().is_ok()
                    && let Some(lease) = &lease
                {
                    let _ = lease.confirmed();
                }
                crash_tail::startup_failed();
                return Err(error.into());
            }
        };
        let start = std::time::Instant::now();
        let ready = (|| -> Result<()> {
            writeln!(child.stdin.as_mut().context("PROVIDER_LOST")?, "{manifest}")?;
            while !root.join("browser-provider.sock").exists() {
                ensure!(
                    child.try_wait()?.is_none() && start.elapsed() < Duration::from_secs(4),
                    "PROVIDER_LOST"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        })();
        if let Err(error) = ready {
            let _ = child.kill();
            if child.wait().is_ok()
                && let Some(lease) = &lease
            {
                let _ = lease.confirmed();
            }
            stderr.finish(Some("startup"));
            return Err(error);
        }
        Ok((
            Self {
                lease: RefCell::new(lease),
                verified: RefCell::new(verified),
                _directory: directory,
                child: RefCell::new(Some(child)),
                stderr,
                authority,
                version,
                workspaces: Default::default(),
            },
            root,
            generation,
        ))
    }
    pub fn stored(&self) -> bool {
        self.lease.borrow().is_some()
    }
    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }
    pub fn bind(&self, project: &str, workspace: &std::path::Path) -> Result<()> {
        ensure!(workspace.canonicalize()? == workspace, "FORBIDDEN");
        let mut bindings = self.workspaces.borrow_mut();
        ensure!(
            bindings
                .entry(project.into())
                .or_insert_with(|| workspace.to_owned())
                == workspace,
            "STALE_GENERATION"
        );
        Ok(())
    }
    pub fn scope(&self, message: &mut Value, fence: &Value) -> Result<()> {
        if matches!(
            message["method"].as_str(),
            Some(
                "browser.session.open"
                    | "browser.profile.query"
                    | "browser.profile.command"
                    | "standby.prepare"
            )
        ) {
            // 仅复用本代 Host 自己读过的文件。每会话新进程仍独立验证，不接受跳过校验的参数。
            self.verified.borrow_mut().recheck()?;
        }
        let project = fence["page"]["target"]["projectId"]
            .as_str()
            .or_else(|| fence["workspaceId"].as_str())
            .context("FORBIDDEN")?;
        message["workspace"] = json!(self.workspaces.borrow().get(project).context("FORBIDDEN")?);
        message["authority"] = json!(self.authority);
        Ok(())
    }
    pub fn stop(&self) -> Result<()> {
        if let Some(mut child) = self.child.borrow_mut().take() {
            drop(child.stdin.take());
            let exit = child.wait();
            self.stderr
                .finish((!exit.as_ref().is_ok_and(|status| status.success())).then_some("exit"));
            ensure!(exit?.success(), "PROVIDER_LOST");
            if let Some(lease) = self.lease.borrow_mut().take() {
                lease.confirmed()?;
            }
        }
        Ok(())
    }
}
impl Drop for Bundled {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_sibling_requires_active_root_and_verified_browser_group() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let payload = root.join("payload");
        let exe = payload.join("areal-core/bin/areal");
        let bundle = payload.join("browser");
        let staged = Some(payload.as_path());
        assert!(sibling_in(&exe, staged).unwrap().is_none());
        fs::create_dir_all(&bundle).unwrap();
        assert_eq!(sibling_in(&exe, staged).unwrap(), Some(bundle.clone()));
        assert!(sibling_in(&exe, Some(&root)).is_err());
        assert!(
            sibling_in(&root.join("bin/areal"), staged)
                .unwrap()
                .is_none()
        );
        let app = root.join("Contents/Resources");
        fs::create_dir_all(app.join("areal-browser")).unwrap();
        assert!(sibling_in(&app.join("areal-core/bin/areal"), staged).is_err());
        verify_sibling(&exe, &bundle, staged, |_| Ok(())).unwrap();
        let error = verify_sibling(&exe, &bundle, staged, |group| {
            assert_eq!(group, "browser");
            anyhow::bail!("revoked")
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "revoked");
        fs::remove_dir(&bundle).unwrap();
        std::os::unix::fs::symlink(&root, &bundle).unwrap();
        assert!(sibling_in(&exe, staged).is_err());
    }

    #[test]
    fn read_bundle_version_prefers_versions_json_and_falls_back_to_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = json!({"version":"131.0.6778.0"});
        assert_eq!(
            read_bundle_version(dir.path(), &manifest).as_deref(),
            Some("131.0.6778.0")
        );
        fs::write(
            dir.path().join("versions.json"),
            r#"{"browserVersion":"132.0.6834.110"}"#,
        )
        .unwrap();
        assert_eq!(
            read_bundle_version(dir.path(), &manifest).as_deref(),
            Some("132.0.6834.110")
        );
    }
}
