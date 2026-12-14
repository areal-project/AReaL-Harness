//! 仅从同一应用资源目录启动固定的浏览器部署，客户端不提供路径、密钥或套接字。
use super::*;
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::PathBuf,
    process::{Child, Command, Stdio},
};
pub(super) struct Bundled {
    _directory: tempfile::TempDir,
    child: RefCell<Option<Child>>,
    authority: String,
    workspaces: RefCell<BTreeMap<String, PathBuf>>,
}
impl Bundled {
    pub fn launch(host: &Host) -> Result<(Self, PathBuf, Uuid)> {
        let executable = std::env::current_exe()?.canonicalize()?;
        ensure!(
            executable.ends_with("Contents/Resources/areal-core/bin/areal"),
            "FORBIDDEN"
        );
        let bundle = executable
            .ancestors()
            .nth(3)
            .context("FORBIDDEN")?
            .join("areal-browser");
        ensure!(bundle.canonicalize()? == bundle, "FORBIDDEN");
        let mut manifest: Value = serde_json::from_slice(&fs::read(bundle.join("manifest.json"))?)?;
        for key in ["runtime", "node", "provider", "chromium", "worker"] {
            let pin = &mut manifest[key];
            let path = bundle.join(pin["path"].as_str().context("FORBIDDEN")?);
            let metadata = path.symlink_metadata()?;
            ensure!(
                path.starts_with(&bundle)
                    && path.canonicalize()? == path
                    && metadata.is_file()
                    && metadata.mode() & 0o6022 == 0
                    && metadata.mode() & 0o111 != 0
                    && pin["sha256"] == areal_local_service::storage::file_digest(&path)?,
                "FORBIDDEN"
            );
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
        let mut child = Command::new(manifest["node"]["path"].as_str().context("FORBIDDEN")?)
            .arg(manifest["provider"]["path"].as_str().context("FORBIDDEN")?)
            .env_clear()
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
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
            let _ = child.wait();
            return Err(error);
        }
        Ok((
            Self {
                _directory: directory,
                child: RefCell::new(Some(child)),
                authority,
                workspaces: Default::default(),
            },
            root,
            generation,
        ))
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
            let exit = child.wait()?;
            ensure!(exit.success(), "PROVIDER_LOST");
        }
        Ok(())
    }
}
impl Drop for Bundled {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}
