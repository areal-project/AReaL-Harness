use super::*;

pub(super) static FEATURE: Feature = Feature {
    enabled: true,
    validate: |params| {
        // 通用网关已验证闭合参数、UUID、URL 和计数器。
        ensure!(
            matches!(
                params["op"].as_str(),
                Some(
                    "allowNextDownload"
                        | "cancelFileHandoff"
                        | "cancelDownload"
                        | "fileHandoff"
                        | "authorizeFrameOrigin"
                        | "reloadFrameOrigin"
                        | "revokeFrameOrigin"
                        | "openDocument"
                )
            ),
            "INVALID_PARAMS"
        );
        Ok(())
    },
    handle: |_, page, params, result| {
        Box::pin(async move {
            ensure!(
                page.snapshot()["fence"] == params["fence"],
                "STALE_GENERATION"
            );
            receipt(params, result)
        })
    },
    event: |_| None,
};

fn receipt(params: &Value, result: &Value) -> Result<Value> {
    ensure!(
        result["confirmed"] == true
            && result["op"] == params["op"]
            && result["fence"] == params["fence"],
        "PROVIDER_LOST"
    );
    if result["rejected"] == true {
        return Ok(json!({"error":{"code":"FORBIDDEN"}}));
    }
    // 只投影协议声明的标识，不将路径、私有头或文档内容带入持久回执。
    let mut value = json!({"method":"browser.transfer.command","op":params["op"]});
    let key = match params["op"].as_str() {
        Some("allowNextDownload") => "intentId",
        Some("fileHandoff") => "downloadId",
        _ => return Ok(value),
    };
    validate_uuid(&result[key])?;
    value[key] = result[key].clone();
    Ok(value)
}

impl Page {
    pub(super) async fn resolve_document(
        &self,
        host: &Host,
        document_ref: &str,
        scope: &str,
    ) -> Result<std::path::PathBuf> {
        let grant = self.authorized(
            host,
            &permissions("browser.transfer.command", "openDocument", false),
        )?;
        let state = self.snapshot();
        let file = document_path(
            &grant,
            &state["fence"]["page"]["target"],
            document_ref,
            scope,
        )?;
        bind_source(host, self, document_ref, scope, &file, None).await?;
        Ok(file)
    }
}

// 工具的单文件授权由原 Core 计划提供，不能借用交互端的目录许可。
// 固定入口字节后才交给受限进程，拒绝审批期间的文件替换。
pub(super) async fn tool_document(
    host: &Host,
    page: &Page,
    args: &Value,
    plan: Option<&Value>,
) -> Result<Value> {
    let workspace = host
        .slots
        .borrow()
        .get(&page.project)
        .context("FORBIDDEN")?
        .registration
        .workspace
        .canonicalize()?;
    let path = std::path::Path::new(id(&args["parameters"]["path"])?);
    let file = workspace.join(path).canonicalize()?;
    ensure!(
        file.starts_with(&workspace)
            && file
                .extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| matches!(x.to_ascii_lowercase().as_str(), "htm" | "html")),
        "FORBIDDEN"
    );
    let entry = file.clone();
    let bytes = tokio::task::spawn_blocking(move || {
        read_resource(
            &entry,
            false,
            entry
                .file_name()
                .and_then(|x| x.to_str())
                .context("FORBIDDEN")?,
        )
    })
    .await??;
    let document = json!({"scope":{"kind":"exactHtml","canonicalFile":file},"entryDigest":areal_local_service::storage::digest(&bytes)});
    if let Some(plan) = plan {
        ensure!(plan["document"] == document, "STALE_GENERATION");
        let reference = validate_uuid(&plan["preparedActionId"])?;
        bind_source(host, page, reference, "exactHtml", &file, Some(bytes)).await?;
    }
    Ok(document)
}

// 引用只能索引原主体的私有授权。路径不来自请求，也不进入回执。
fn document_path(
    grant: &Value,
    target: &Value,
    reference: &str,
    scope: &str,
) -> Result<std::path::PathBuf> {
    let entry = &grant["documents"][reference];
    ensure!(
        entry["target"] == *target
            && entry["scope"] == scope
            && matches!(scope, "workspaceDirectory" | "exactHtml"),
        "FORBIDDEN"
    );
    let path = std::path::PathBuf::from(entry["path"].as_str().context("FORBIDDEN")?);
    ensure!(
        path.is_absolute()
            && path.canonicalize().ok().as_ref() == Some(&path)
            && path
                .extension()
                .and_then(|x| x.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("html")
                    || extension.eq_ignore_ascii_case("htm")),
        "FORBIDDEN"
    );
    Ok(path)
}

// Worker 没有工作区读取权限。单次连接只服务原引用的入口和同目录静态资源，
// 握手后立即移除套接字名，页面撤销或关闭会结束连接。
async fn bind_source(
    host: &Host,
    page: &Page,
    reference: &str,
    scope: &str,
    file: &std::path::Path,
    approved: Option<Vec<u8>>,
) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncReadExt;
    let fence = page.snapshot()["fence"].clone();
    let original = host
        .browsers()
        .lookup(&fence["page"], &page.principal, &page.project)?;
    let root = host
        .slots
        .borrow()
        .get(&page.project)
        .context("FORBIDDEN")?
        .registration
        .workspace
        .canonicalize()?;
    ensure!(file.starts_with(root), "FORBIDDEN");
    let directory = tempfile::tempdir()?;
    std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))?;
    let path = directory.path().join("source");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let secret = uuid();
    let mut request =
        json!({"fence":fence,"socket":path,"secret":secret,"documentRef":reference,"scope":scope});
    if approved.is_some() {
        request["agent"] = json!(true);
    }
    let verify = || -> Result<()> {
        ensure!(page.snapshot()["fence"] == fence, "STALE_GENERATION");
        let grant = page.authorized(
            host,
            &permissions("browser.transfer.command", "openDocument", false),
        )?;
        if approved.is_some() {
            ensure!(page.snapshot()["owner"] == "agent", "FORBIDDEN");
            return Ok(());
        }
        ensure!(
            document_path(&grant, &fence["page"]["target"], reference, scope)? == file,
            "FORBIDDEN"
        );
        Ok(())
    };
    let deployment = host.browsers().deployment()?;
    let response = deployment
        .request_checked("browser.transfer.bindDocument", &fence, &request, verify)
        .await?;
    ensure!(response["confirmed"] == true, "PROVIDER_LOST");
    let stream = tokio::time::timeout(Duration::from_secs(3), async {
        let (mut stream, _) = listener.accept().await?;
        ensure!(
            stream.peer_cred()?.uid() == unsafe { libc::geteuid() },
            "FORBIDDEN"
        );
        let mut proof = [0u8; 36];
        stream.read_exact(&mut proof).await?;
        ensure!(proof == secret.as_bytes(), "FORBIDDEN");
        Ok::<_, anyhow::Error>(stream)
    })
    .await??;
    verify()?;
    let file = file.to_owned();
    let directory_access = scope == "workspaceDirectory";
    let weak = Rc::downgrade(&original);
    tokio::task::spawn_local(async move {
        if let Some(bytes) = approved {
            use tokio::io::AsyncWriteExt;
            let mut stream = stream;
            let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
                return;
            };
            let mut request = vec![0u8; name.len()];
            if stream.read_u32().await.ok() == Some(name.len() as u32)
                && stream.read_exact(&mut request).await.is_ok()
                && request == name.as_bytes()
                && weak.upgrade().is_some_and(|p| {
                    p.snapshot()["owner"] == "agent" && p.snapshot()["fence"] == fence
                })
                && stream.write_u32(bytes.len() as u32).await.is_ok()
            {
                let _ = stream.write_all(&bytes).await;
            }
            return;
        }
        let _ = serve_source(stream, file, directory_access, || {
            weak.upgrade().is_some_and(|page| {
                let state = page.snapshot();
                let generation = state["fence"]["documentGeneration"].as_u64();
                let initial = fence["documentGeneration"].as_u64().unwrap();
                let epoch = state["fence"]["controlEpoch"].as_u64();
                let original_epoch = fence["controlEpoch"].as_u64().unwrap();
                state["fence"]["page"] == fence["page"]
                    && state["fence"]["pageGeneration"] == fence["pageGeneration"]
                    && ((generation == Some(initial) && epoch == Some(original_epoch))
                        || (generation == Some(initial + 1) && epoch == Some(original_epoch + 1)))
                    && !matches!(state["owner"].as_str(), Some("closed" | "agent"))
            })
        })
        .await;
    });
    Ok(())
}

async fn serve_source(
    mut stream: tokio::net::UnixStream,
    file: std::path::PathBuf,
    directory: bool,
    valid: impl Fn() -> bool,
) -> Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    loop {
        let length = stream.read_u32().await? as usize;
        ensure!(length > 0 && length <= 4096 && valid(), "FORBIDDEN");
        let mut name = vec![0; length];
        stream.read_exact(&mut name).await?;
        let name = String::from_utf8(name)?;
        let entry = file.clone();
        let bytes =
            tokio::task::spawn_blocking(move || read_resource(&entry, directory, &name)).await?;
        ensure!(valid(), "FORBIDDEN");
        match bytes {
            Ok(body) => {
                stream.write_u32(body.len() as u32).await?;
                stream.write_all(&body).await?;
            }
            Err(_) => stream.write_u32(u32::MAX).await?,
        }
    }
}

fn read_resource(entry: &std::path::Path, directory: bool, name: &str) -> Result<Vec<u8>> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    const LIMIT: u64 = 20 * 1024 * 1024;
    ensure!(
        name.split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.contains(['\\', '\0'])),
        "FORBIDDEN"
    );
    let path = entry.parent().context("FORBIDDEN")?.join(name);
    if path != entry {
        let extension = path
            .extension()
            .and_then(|x| x.to_str())
            .context("FORBIDDEN")?
            .to_ascii_lowercase();
        ensure!(
            directory
                && matches!(
                    extension.as_str(),
                    "css"
                        | "js"
                        | "mjs"
                        | "png"
                        | "jpg"
                        | "jpeg"
                        | "gif"
                        | "webp"
                        | "avif"
                        | "ico"
                        | "svg"
                        | "woff"
                        | "woff2"
                        | "ttf"
                        | "otf"
                ),
            "FORBIDDEN"
        );
    }
    ensure!(path.canonicalize()? == path, "FORBIDDEN");
    let before = path.metadata()?;
    ensure!(before.is_file() && before.len() <= LIMIT, "FORBIDDEN");
    let mut source = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)?;
    let version = |m: &std::fs::Metadata| {
        (
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
        )
    };
    let same = |m: &std::fs::Metadata| m.is_file() && version(m) == version(&before);
    ensure!(same(&source.metadata()?), "FORBIDDEN");
    let mut body = Vec::with_capacity(before.len() as usize);
    source.by_ref().take(LIMIT + 1).read_to_end(&mut body)?;
    ensure!(
        body.len() as u64 == before.len()
            && same(&source.metadata()?)
            && same(&path.metadata()?)
            && path.canonicalize()? == path,
        "FORBIDDEN"
    );
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_transfer_receipts_are_scoped_and_redacted() {
        for (op, key) in [
            ("allowNextDownload", "intentId"),
            ("fileHandoff", "downloadId"),
        ] {
            let params = json!({"op":op,"fence":{"controlEpoch":1}});
            let mut result =
                json!({"confirmed":true,"op":op,"fence":params["fence"],"path":"private"});
            assert!(receipt(&params, &result).is_err());
            result[key] = json!(Uuid::new_v4());
            let ack = receipt(&params, &result).unwrap();
            assert_eq!(ack[key], result[key]);
            assert!(ack.get("path").is_none());
            result["fence"]["controlEpoch"] = json!(2);
            assert!(receipt(&params, &result).is_err());
        }
    }

    #[test]
    fn browser_transfer_document_requires_original_scope_and_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("entry.html");
        std::fs::write(&path, b"entry").unwrap();
        let target = json!({"projectId":"p","threadId":"t","serviceGeneration":"s"});
        let reference = uuid();
        let grant = json!({"documents":{(reference.clone()):{"path":path,"scope":"exactHtml","target":target}}});
        assert_eq!(
            document_path(&grant, &target, &reference, "exactHtml").unwrap(),
            path
        );
        assert!(document_path(&grant, &target, &reference, "workspaceDirectory").is_err());
        assert!(document_path(&grant, &target, &uuid(), "exactHtml").is_err());
        for key in ["projectId", "threadId", "serviceGeneration"] {
            let mut other = target.clone();
            other[key] = json!("changed");
            assert!(document_path(&grant, &other, &reference, "exactHtml").is_err());
        }
    }

    #[test]
    fn browser_transfer_resources_are_confined_and_bounded() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("entry.html");
        std::fs::write(&file, b"page").unwrap();
        std::fs::write(root.join("good.js"), b"script").unwrap();
        symlink(root.join("good.js"), root.join("alias.js")).unwrap();
        assert_eq!(read_resource(&file, false, "entry.html").unwrap(), b"page");
        assert_eq!(read_resource(&file, true, "good.js").unwrap(), b"script");
        assert!(read_resource(&file, false, "good.js").is_err());
        for path in [
            "alias.js",
            "../good.js",
            "/good.js",
            "entry.json",
            ".private.js",
        ] {
            assert!(read_resource(&file, true, path).is_err());
        }
        let f = std::fs::File::create(&file).unwrap();
        f.set_len(20 * 1024 * 1024).unwrap();
        assert_eq!(
            read_resource(&file, false, "entry.html").unwrap().len(),
            20 * 1024 * 1024
        );
        f.set_len(20 * 1024 * 1024 + 1).unwrap();
        assert!(read_resource(&file, false, "entry.html").is_err());
    }
}
