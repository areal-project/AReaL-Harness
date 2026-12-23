use super::*;
#[path = "workspace_media.rs"]
mod media;
use hyper::{Method, StatusCode};
use serde::{
    Deserialize, Deserializer,
    de::{Error, MapAccess, Visitor},
};
use std::os::unix::fs::OpenOptionsExt;

#[derive(Deserialize)]
struct Manifest {
    #[serde(deserialize_with = "digests")]
    sha256: BTreeMap<String, String>,
}

fn digests<'de, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<BTreeMap<String, String>, D::Error> {
    struct Unique;
    impl<'de> Visitor<'de> for Unique {
        type Value = BTreeMap<String, String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("unique asset paths")
        }
        fn visit_map<A: MapAccess<'de>>(
            self,
            mut a: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut out = BTreeMap::new();
            while let Some((key, value)) = a.next_entry::<String, String>()? {
                if key.contains('\\')
                    || key.split('/').any(|s| matches!(s, "" | "." | ".."))
                    || out.insert(key, value).is_some()
                {
                    return Err(A::Error::custom("invalid manifest"));
                }
            }
            Ok(out)
        }
    }
    d.deserialize_map(Unique)
}

fn read_regular(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let metadata = f.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

pub(super) fn snapshot(root: &Path) -> Option<Rc<BTreeMap<String, Bytes>>> {
    // NSH 随包提供可核对的完整清单。CLI 配置目录和原有 Electron 布局仍可直接建立快照。
    let mut expected = if root.ends_with("Resources/areal-gui")
        && root
            .parent()?
            .parent()?
            .join("MacOS/AReaLHarnessNSH")
            .exists()
    {
        let raw = read_regular(
            &root.parent()?.join("build-provenance.json"),
            4 * 1024 * 1024,
        )?;
        let Manifest {
            sha256: mut entries,
        } = serde_json::from_slice(&raw).ok()?;
        entries.retain(|key, _| key.starts_with("areal-gui/"));
        Some(entries)
    } else {
        None
    };
    let mut files = BTreeMap::new();
    let mut remaining = 64 * 1024 * 1024u64;
    let mut dirs = vec![root.to_owned()];
    let mut count = 0;
    while let Some(dir) = dirs.pop() {
        if !dir.symlink_metadata().ok()?.is_dir() {
            return None;
        }
        for entry in std::fs::read_dir(dir).ok()? {
            count += 1;
            if count > 8192 {
                return None;
            }
            let entry = entry.ok()?;
            let path = entry.path();
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                dirs.push(path);
                continue;
            }
            if !kind.is_file() {
                return None;
            }
            let name = path.strip_prefix(root).ok()?.to_str()?.to_owned();
            let limit = remaining.min(32 * 1024 * 1024);
            let bytes = read_regular(&path, limit)?;
            if let Some(entries) = expected.as_mut()
                && entries.remove(&format!("areal-gui/{name}"))? != storage::digest(&bytes)
            {
                return None;
            }
            remaining -= bytes.len() as u64;
            files.insert(name, Bytes::from(bytes));
        }
    }
    if expected.is_some_and(|entries| !entries.is_empty()) {
        return None;
    }
    files.get("index.html").filter(|b| !b.is_empty())?;
    Some(Rc::new(files))
}

fn response(status: StatusCode, bytes: impl Into<Bytes>, mime: &str) -> Response<Full<Bytes>> {
    let mut builder = Response::builder().status(status);
    if matches!(
        status,
        StatusCode::FORBIDDEN | StatusCode::SERVICE_UNAVAILABLE
    ) {
        builder = builder.header("connection", "close");
    }
    builder
        .header("content-type", mime)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .body(Full::new(bytes.into()))
        .unwrap()
}

// 只接受独立页面生成器的固定顺序和标识符，不把任意查询串传给网页或认证端点。
fn standalone_query(query: &str) -> bool {
    fn valid_id(raw: &str) -> bool {
        let id = percent_encoding::percent_decode_str(raw);
        let Ok(id) = id.decode_utf8() else {
            return false;
        };
        (1..=256).contains(&id.len())
            && !matches!(id.as_ref(), "." | "..")
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
    }
    query == "surface=bots"
        || (query.len() <= 1600
            && query
                .strip_prefix("surface=trajectory&projectId=")
                .and_then(|rest| rest.split_once("&threadId="))
                .is_some_and(|(project, thread)| valid_id(project) && valid_id(thread)))
}

fn surface_route(path: &str, query: Option<&str>) -> bool {
    match (path, query) {
        ("/settings" | "/tasks" | "/bots", None) => true,
        ("/trajectory", Some(q)) => q
            .strip_prefix("projectId=")
            .and_then(|q| q.split_once("&threadId="))
            .is_some_and(|(p, t)| scoped::identifier(p) && scoped::identifier(t)),
        _ => false,
    }
}

pub(super) fn reject_invalid_target<B>(
    origin: &str,
    request: &Request<B>,
) -> Option<Response<Full<Bytes>>> {
    let valid = (if matches!(
        request.uri().path(),
        "/settings" | "/tasks" | "/bots" | "/trajectory"
    ) {
        request.method() == Method::GET
            && surface_route(request.uri().path(), request.uri().query())
    } else {
        request.uri().query().is_none_or(|query| {
            request.method() == Method::GET
                && request.uri().path() == "/"
                && standalone_query(query)
        })
    }) && request.uri().authority().is_none()
        && request.headers().get_all("host").iter().count() == 1
        && request
            .headers()
            .get("host")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|host| Some(host) == origin.strip_prefix("http://"));
    (!valid).then(|| {
        response(
            StatusCode::FORBIDDEN,
            format!("Open {origin}/ to use the local web interface.\n"),
            "text/plain; charset=utf-8",
        )
    })
}

pub(super) async fn request(
    host: &Rc<Host>,
    endpoint: &LoopbackEndpoint,
    request: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let path = request.uri().path().to_owned();
    if path == "/host/media" {
        return media::request(host, endpoint, request).await;
    }
    if path.starts_with("/host/auth/") {
        if (path == "/host/auth/surface-ticket" && request.headers().contains_key("cookie"))
            || request.method() != Method::POST
            || request.headers().get_all("origin").iter().count() != 1
            || request
                .headers()
                .get("origin")
                .and_then(|value| value.to_str().ok())
                != Some(endpoint.origin.as_str())
            || request
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok())
                .is_none_or(|value| !value.eq_ignore_ascii_case("application/json"))
        {
            return response(StatusCode::FORBIDDEN, Bytes::new(), "application/json");
        }
        let result = async {
            let body =
                tokio::time::timeout(TIMEOUT, Limited::new(request.into_body(), 8192).collect())
                    .await?
                    .map_err(|_| anyhow::anyhow!("invalid authentication body"))?
                    .to_bytes();
            let params: Value = serde_json::from_slice(&body)?;
            match path.as_str() {
                "/host/auth/surface-ticket" => host.loopback.redeem_surface(host, None, params),
                "/host/auth/challenge" => host
                    .loopback
                    .browser
                    .borrow_mut()
                    .as_mut()
                    .context("authentication unavailable")?
                    .challenge(&endpoint.origin, &params),
                "/host/auth/ticket" => {
                    let device_id = host
                        .loopback
                        .browser
                        .borrow_mut()
                        .as_mut()
                        .context("authentication unavailable")?
                        .authenticate(&endpoint.origin, &params)?;
                    let mut ticket = host.loopback.mint_ticket(
                        LocalWebTicketParams {
                            client_instance_id: None,
                            window_epoch: None,
                            origin: endpoint.origin.clone(),
                            expected_generation: host.identity.generation.clone(),
                            profile: None,
                        },
                        Some(device_id),
                    )?;
                    ticket.preferred_source_id =
                        crate::remote_state::RemoteState::selected_source(&host.home)?;
                    Ok(serde_json::to_value(ticket)?)
                }
                _ => anyhow::bail!("unknown authentication route"),
            }
        }
        .await;
        return match result {
            Ok(value) => response(
                StatusCode::OK,
                serde_json::to_vec(&value).unwrap(),
                "application/json",
            ),
            Err(_) => response(
                StatusCode::FORBIDDEN,
                Bytes::from_static(b"{\"error\":\"authentication failed\"}"),
                "application/json",
            ),
        };
    }
    if request.method() != Method::GET {
        return response(StatusCode::METHOD_NOT_ALLOWED, Bytes::new(), "text/plain");
    }
    let Some(root) = host.loopback.ui_root.borrow().clone() else {
        return response(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(b"Shared web interface is unavailable. For a source build, build the renderer or set AREAL_WEB_UI_ROOT to its absolute dist directory before starting Host. The packaged interface is supplied by AReaL Harness GUI.app, not the standalone CLI. Install or upgrade the desktop application. When Host is idle, run areal-harness host stop, then open the desktop application (or run its Contents/Resources/areal-core/bin/areal host run) and retry areal-harness web. Do not restart Host while tasks are active."),
            "text/plain",
        );
    };
    let decoded = match percent_encoding::percent_decode_str(&path).decode_utf8() {
        Ok(value) => value,
        Err(_) => return response(StatusCode::BAD_REQUEST, Bytes::new(), "text/plain"),
    };
    let relative = if decoded == "/" || surface_route(&path, request.uri().query()) {
        "index.html"
    } else {
        decoded.trim_start_matches('/')
    };
    if Path::new(relative)
        .components()
        .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return response(StatusCode::NOT_FOUND, Bytes::new(), "text/plain");
    }
    let Some(bytes) = root.get(relative).cloned() else {
        return response(StatusCode::NOT_FOUND, Bytes::new(), "text/plain");
    };
    let path = Path::new(relative);
    let mime = match path.extension().and_then(|value| value.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript",
        Some("css") => "text/css",
        Some("json") => "application/json",
        Some("wasm") => "application/wasm",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("webmanifest") => "application/manifest+json",
        _ => "application/octet-stream",
    };
    let mut result = response(StatusCode::OK, bytes, mime);
    result.headers_mut().insert("content-security-policy", hyper::header::HeaderValue::from_str(&format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' {}; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        endpoint.websocket_url.trim_end_matches("/host/socket")
    )).unwrap());
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_pages_only_accept_the_two_root_get_routes() {
        let allowed = |method, uri: &str| {
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header("host", "127.0.0.1:3210")
                .body(())
                .unwrap();
            reject_invalid_target("http://127.0.0.1:3210", &request).is_none()
        };
        for uri in [
            "/?surface=bots",
            "/?surface=trajectory&projectId=p%3A1&threadId=t_2.3-4",
        ] {
            assert!(allowed(Method::GET, uri));
            assert!(!allowed(Method::POST, uri));
            assert!(!allowed(Method::HEAD, uri));
        }
        for uri in [
            "/host/socket?surface=bots",
            "/host/auth/ticket?surface=bots",
            "/index.html?surface=bots",
            "/?surface=settings",
            "/?surface=bots&ticket=bad",
            "/?surface=bots&surface=bots",
            "/?surface=trajectory&projectId=p",
            "/?surface=trajectory&projectId=&threadId=t",
            "/?surface=trajectory&projectId=p&threadId=t&token=bad",
            "/?surface=trajectory&projectId=p&threadId=t&threadId=t",
            "/?surface=trajectory&projectId=..&threadId=t",
            "/?surface=trajectory&projectId=p&threadId=%2Ftmp",
            "/?surface=trajectory&projectId=p%26secret%3Dx&threadId=t",
            "/?surface=trajectory&projectId=p&threadId=%252F",
            "/?surface=trajectory&projectId=p&threadId=%00",
            &format!(
                "/?surface=trajectory&projectId=p&threadId={}",
                "x".repeat(257)
            ),
        ] {
            assert!(!allowed(Method::GET, uri), "{uri}");
        }
    }

    #[tokio::test]
    async fn invalid_target_shows_only_the_bound_origin() {
        let origin = "http://127.0.0.1:3210";
        for (uri, hosts) in [
            ("/", vec!["localhost:3210"]),
            ("/", vec!["example.invalid"]),
            ("/", vec!["127.0.0.1:3211"]),
            ("/", vec![]),
            ("/", vec!["127.0.0.1:3210", "127.0.0.1:3210"]),
            ("/?query", vec!["127.0.0.1:3210"]),
            ("http://example.invalid/", vec!["127.0.0.1:3210"]),
        ] {
            let mut request = Request::builder().uri(uri);
            for host in hosts {
                request = request.header("host", host);
            }
            let response = reject_invalid_target(origin, &request.body(()).unwrap()).unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                response.headers()["content-type"],
                "text/plain; charset=utf-8"
            );
            assert_eq!(
                response.into_body().collect().await.unwrap().to_bytes(),
                "Open http://127.0.0.1:3210/ to use the local web interface.\n"
            );
        }
        let valid = Request::builder()
            .uri("/")
            .header("host", "127.0.0.1:3210")
            .body(())
            .unwrap();
        assert!(reject_invalid_target(origin, &valid).is_none());
    }
}

#[cfg(test)]
#[test]
fn web_http_snapshot_rejects_ambiguous_manifest_and_special_files() {
    use std::fs;
    let tmp = tempfile::tempdir().unwrap();
    let resources = tmp.path().join("Resources");
    let root = resources.join("areal-gui");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir(tmp.path().join("MacOS")).unwrap();
    fs::write(tmp.path().join("MacOS/AReaLHarnessNSH"), "").unwrap();
    let index = root.join("index.html");
    fs::write(&index, "shell").unwrap();
    let manifest = resources.join("build-provenance.json");
    let item = format!(r#""areal-gui/index.html":"{}""#, storage::digest(b"shell"));
    let valid = format!(r#"{{"sha256":{{{item}}}}}"#);
    fs::write(&manifest, &valid).unwrap();
    assert!(snapshot(&root).is_some());
    for invalid in [
        format!(r#"{{"sha256":{{{item},{item}}}}}"#),
        format!(r#"{{"sha256":{{}},"sha256":{{{item}}}}}"#),
        format!(r#"{{"sha256":{{{item},"../x":"x"}}}}"#),
        format!(r#"{{"sha256":{{{item},"x\\y":"x"}}}}"#),
    ] {
        fs::write(&manifest, invalid).unwrap();
        assert!(snapshot(&root).is_none());
    }
    fs::write(&manifest, valid).unwrap();
    fs::rename(&manifest, resources.join("other")).unwrap();
    std::os::unix::fs::symlink("other", &manifest).unwrap();
    assert!(snapshot(&root).is_none());
    fs::remove_file(&manifest).unwrap();
    fs::create_dir(&manifest).unwrap();
    assert!(read_regular(&manifest, 1024).is_none());
    let fifo = resources.join("fifo");
    let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
    // 路径在临时目录中，打开管道必须立即拒绝，不能等待写端。
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    assert!(read_regular(&fifo, 1024).is_none());
}
