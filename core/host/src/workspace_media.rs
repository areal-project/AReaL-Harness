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
    let reject = |status| response(status, Bytes::new(), "text/plain");
    if req.uri().query().is_some()
        || headers.contains_key("cookie")
        || headers.get_all("origin").iter().count() != 1
        || headers["origin"] != ELECTRON_ORIGIN
    {
        return reject(DENIED);
    }
    let mut reply = if req.method() == Method::OPTIONS {
        reject(StatusCode::NO_CONTENT)
    } else {
        match read(host, endpoint, req).await {
            Ok((bytes, mime)) => response(StatusCode::OK, bytes, mime),
            Err(status) => reject(status),
        }
    };
    let headers = reply.headers_mut();
    headers.insert(
        "access-control-allow-origin",
        ELECTRON_ORIGIN.parse().unwrap(),
    );
    headers.insert("access-control-allow-methods", "POST".parse().unwrap());
    headers.insert(
        "access-control-allow-headers",
        "authorization, content-type".parse().unwrap(),
    );
    reply
}

type Media = std::result::Result<(Vec<u8>, &'static str), StatusCode>;

async fn read(host: &Rc<Host>, endpoint: &LoopbackEndpoint, req: Request<Incoming>) -> Media {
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
        .consume(token, ELECTRON_ORIGIN, &endpoint.generation)
        .map_err(|_| DENIED)?;
    if !matches!(ticket.desktop, Some(DesktopTicketKind::Electron)) || ticket.device_id.is_some() {
        return Err(DENIED);
    }
    let profile = ticket.profile.ok_or(DENIED)?;
    let source = host
        .migration
        .navigation_source_id(Path::new(&profile))
        .ok()
        .flatten()
        .ok_or(DENIED)?;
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
    let relative = if path.is_absolute() {
        path.strip_prefix(root).map_err(|_| DENIED)?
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
    let mut fd = open("/", flags | OFlags::DIRECTORY, Mode::empty()).map_err(|_| DENIED)?;
    let mut parts = root
        .strip_prefix("/")
        .map_err(|_| DENIED)?
        .components()
        .chain(relative.components())
        .peekable();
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
