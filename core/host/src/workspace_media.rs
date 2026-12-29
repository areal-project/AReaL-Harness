use super::*;
use crate::server::session_commands::resolve_project_scope;
use rustix::fs::{Mode, OFlags, open, openat};
use std::{fs::File, os::unix::fs::MetadataExt, path::Component};

const LIMIT: u64 = 20 * 1024 * 1024;
const DENIED: StatusCode = StatusCode::FORBIDDEN;

pub(super) async fn request(
    host: &Rc<Host>,
    endpoint: &LoopbackEndpoint,
    req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let headers = req.headers();
    let media_response = |status, bytes: Bytes, mime: &str| {
        let mut reply = response(status, bytes, mime);
        let headers = reply.headers_mut();
        // Loopback 对整条连接设有时限，不让浏览器复用即将到期的媒体连接。
        headers.insert("connection", "close".parse().unwrap());
        headers.insert(
            "content-security-policy",
            "default-src 'none'; sandbox".parse().unwrap(),
        );
        reply
    };
    let reject = |status| media_response(status, Bytes::new(), "text/plain");
    if req.uri().query().is_some()
        || headers.contains_key("cookie")
        || headers.get_all("origin").iter().count() != 1
    {
        return reject(DENIED);
    }
    let origin = match headers["origin"].to_str() {
        Ok(ELECTRON_ORIGIN) => ELECTRON_ORIGIN,
        Ok(NSH_ORIGIN) => NSH_ORIGIN,
        _ => return reject(DENIED),
    };
    let mut reply = if req.method() == Method::OPTIONS {
        reject(StatusCode::NO_CONTENT)
    } else {
        match read(host, endpoint, req, origin).await {
            Ok((bytes, mime)) => media_response(StatusCode::OK, bytes.into(), mime),
            Err(status) => reject(status),
        }
    };
    let headers = reply.headers_mut();
    headers.insert("access-control-allow-origin", origin.parse().unwrap());
    headers.insert("access-control-allow-methods", "POST".parse().unwrap());
    headers.insert(
        "access-control-allow-headers",
        "authorization, content-type".parse().unwrap(),
    );
    reply
}

type Media = std::result::Result<(Vec<u8>, &'static str), StatusCode>;

async fn read(
    host: &Rc<Host>,
    endpoint: &LoopbackEndpoint,
    req: Request<Incoming>,
    origin: &str,
) -> Media {
    let headers = req.headers();
    if req.method() != Method::POST
        || headers.get_all("authorization").iter().count() != 1
        || headers
            .get("content-type")
            .is_none_or(|v| v != "application/json")
    {
        return Err(DENIED);
    }
    let token = headers["authorization"]
        .to_str()
        .ok()
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(DENIED)?;
    let ticket = host
        .loopback
        .consume(token, origin, &endpoint.generation)
        .map_err(|_| DENIED)?;
    let Some(DesktopTicketKind::Native {
        desktop: true,
        parent,
    }) = ticket.desktop
    else {
        return Err(DENIED);
    };
    if ticket.device_id.is_some() || !host.gateway.workbench.desktop.parent(&parent) {
        return Err(DENIED);
    }
    let source = crate::server::native_desktop::source(host).map_err(|_| DENIED)?;
    let body = Limited::new(req.into_body(), 32768)
        .collect()
        .await
        .map_err(|_| DENIED)?
        .to_bytes();
    let params: Value = serde_json::from_slice(&body).map_err(|_| DENIED)?;
    if !params.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| matches!(k.as_str(), "projectId" | "threadId" | "operation" | "path"))
    }) || params
        .get("threadId")
        .is_some_and(|v| v.as_str().is_none_or(str::is_empty))
    {
        return Err(DENIED);
    }
    let path = params["path"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= 16384)
        .ok_or(DENIED)?
        .to_owned();
    let pdf = match params["operation"].as_str() {
        Some("readPdf") => true,
        Some("readImage") => false,
        _ => return Err(DENIED),
    };
    let resolve = || resolve_project_scope(host, &source, &params, true, false);
    let scope = resolve().await.map_err(|_| DENIED)?;
    let root = scope.workspace.clone();
    let data = tokio::task::spawn_blocking(move || load(&root, Path::new(&path), pdf))
        .await
        .map_err(|_| DENIED)??;
    let current = resolve().await.map_err(|_| DENIED)?;
    if current.canonical_id != scope.canonical_id || current.workspace != scope.workspace {
        return Err(DENIED);
    }
    Ok(data)
}

fn load(root: &Path, path: &Path, pdf: bool) -> Media {
    let real_root = root.canonicalize().map_err(|_| DENIED)?;
    if path.components().any(|part| part == Component::ParentDir) {
        return Err(DENIED);
    }
    let relative = if path.is_absolute() {
        // 登记路径可能已规范化，而文档中的绝对路径仍经系统别名（如 /tmp）进入工作区。
        let prefix = if path.starts_with(&real_root) {
            &real_root
        } else if path.starts_with(root) {
            root
        } else {
            // 取最外层匹配，避免工作区内同名软链再次指向根目录时跳过 NOFOLLOW。
            path.ancestors()
                .skip(1)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .find(|parent| {
                    parent.file_name() == real_root.file_name()
                        && parent
                            .canonicalize()
                            .is_ok_and(|actual| actual == real_root)
                })
                .ok_or(DENIED)?
        };
        path.strip_prefix(prefix).map_err(|_| DENIED)?
    } else {
        path
    };
    let ext = relative
        .extension()
        .and_then(|s| s.to_str())
        .ok_or(DENIED)?
        .to_ascii_lowercase();
    let mime = match (pdf, ext.as_str()) {
        (true, "pdf") => "application/pdf",
        (false, "png") => "image/png",
        (false, "jpg" | "jpeg") => "image/jpeg",
        (false, "gif") => "image/gif",
        (false, "webp") => "image/webp",
        _ => return Err(DENIED),
    };
    // 从根目录逐级固定目录描述符，拒绝父目录、末级软链及检查后替换目录的竞态。
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW;
    let mut fd = open(&real_root, flags | OFlags::DIRECTORY, Mode::empty()).map_err(|_| DENIED)?;
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let name = match part {
            Component::Normal(name) => name,
            Component::CurDir => continue,
            _ => return Err(DENIED),
        };
        let mode = if parts.peek().is_some() {
            flags | OFlags::DIRECTORY
        } else {
            flags
        };
        fd = openat(&fd, name, mode, Mode::empty()).map_err(|_| DENIED)?;
    }
    let file = File::from(fd);
    let meta = file.metadata().map_err(|_| DENIED)?;
    if !meta.is_file() {
        return Err(DENIED);
    }
    if meta.len() > LIMIT {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&file)
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| DENIED)?;
    let after = file.metadata().map_err(|_| DENIED)?;
    if bytes.len() as u64 != meta.len()
        || after.len() != meta.len()
        || after.modified().ok() != meta.modified().ok()
        || (after.ctime(), after.ctime_nsec()) != (meta.ctime(), meta.ctime_nsec())
    {
        return Err(DENIED);
    }
    let valid = match mime {
        "application/pdf" => bytes[..bytes.len().min(1024)]
            .windows(5)
            .any(|v| v == b"%PDF-"),
        "image/png" => bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "image/jpeg" => bytes.starts_with(&[255, 216, 255]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    Ok((bytes, mime))
}

#[cfg(test)]
#[test]
fn workspace_media_allows_root_aliases_but_never_interior_links() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().canonicalize().unwrap().join("real");
    let alias = temp.path().join("alias");
    let workspace = real.join("project");
    let logical = alias.join("project");
    std::fs::create_dir_all(workspace.join("docs")).unwrap();
    symlink(&real, &alias).unwrap();
    let file = Path::new("docs/read.pdf");
    std::fs::write(workspace.join(file), b"%PDF-1.7").unwrap();
    symlink(workspace.join("docs"), workspace.join("link")).unwrap();
    symlink(workspace.join(file), workspace.join("link.pdf")).unwrap();
    symlink(&workspace, workspace.join("project")).unwrap();
    for root in [&logical, &workspace] {
        for path in [file.to_owned(), logical.join(file), workspace.join(file)] {
            assert_eq!(load(root, &path, true).unwrap().0, b"%PDF-1.7");
        }
        for path in [
            "link/read.pdf",
            "link.pdf",
            "project/docs/read.pdf",
            "../project/docs/read.pdf",
        ] {
            assert_eq!(load(root, &logical.join(path), true), Err(DENIED));
        }
    }
}
