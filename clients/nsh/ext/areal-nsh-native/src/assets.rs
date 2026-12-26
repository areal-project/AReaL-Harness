//! 长尾 Mode A（/bots、/trajectory）按需本地静态资源服务。
//! 冷启零预封内存、零常驻线程；仅在打开管理窗时按需启动单线程监听，最后一个租约释放后立即停机释放资源。
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, PartialEq)]
pub struct Parent {
    pub handle: String,
    pub host: String,
    pub generation: String,
    pub connection: String,
    pub port: u16,
}

struct ServerHandle {
    port: u16,
    stop: Arc<AtomicBool>,
}

impl ServerHandle {
    fn shutdown(&self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
    }
}

#[derive(Default)]
struct State {
    parent: Option<Parent>,
    epoch: u64,
    next: u64,
    leases: BTreeMap<u64, String>,
    server: Option<ServerHandle>,
}

impl State {
    fn reset(&mut self) {
        self.parent = None;
        self.epoch += 1;
        self.leases.clear();
        if let Some(server) = self.server.take() {
            server.shutdown();
        }
    }
    fn arm(&mut self, parent: Parent, path: String) -> Lease {
        if self.parent.as_ref() != Some(&parent) {
            self.parent = Some(parent);
            self.epoch += 1;
            self.leases.clear();
        }
        self.next += 1;
        self.leases.insert(self.next, path);
        Lease(self.next)
    }
    fn release(&mut self, id: u64) {
        if self.leases.remove(&id).is_some() && self.leases.is_empty() {
            self.reset();
        }
    }
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);
fn lock_state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|poison| {
        let mut state = poison.into_inner();
        state.reset();
        STATE.clear_poison();
        state
    })
}

pub struct Lease(u64);
impl Drop for Lease {
    fn drop(&mut self) {
        lock_state().release(self.0);
    }
}

pub fn disarm(handle: Option<&str>) {
    let mut state = lock_state();
    if handle.is_none_or(|h| state.parent.as_ref().is_some_and(|p| p.handle == h)) {
        state.reset();
    }
}

pub fn arm(parent: Parent, path: String) -> Lease {
    lock_state().arm(parent, path)
}

/// 若尚无活跃租约，立即释放按需启动的静态资源监听线程，避免注册或 arm 失败后空载常驻。
pub fn release_if_idle() {
    let mut state = lock_state();
    if state.leases.is_empty() {
        state.reset();
    }
}

fn resolve_resources_dir() -> Result<PathBuf, &'static str> {
    if let Ok(exe) = std::env::current_exe()
        && let Some(app) = exe
            .ancestors()
            .find(|p| p.extension().is_some_and(|e| e == "app"))
    {
        let res = app.join("Contents/Resources");
        if res.join("areal-gui/index.html").is_file() {
            return Ok(res);
        }
    }
    #[cfg(any(test, debug_assertions))]
    if let Some(root) = std::env::var_os("AREAL_NSH_ASSET_FIXTURE") {
        let root = PathBuf::from(root);
        if root.is_absolute() && root.join("areal-gui/index.html").is_file() {
            return Ok(root);
        }
    }
    Err("assets_unavailable")
}

fn read_bounded(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn load_file_on_demand(resources: &Path, rel: &str) -> Option<Vec<u8>> {
    let trimmed = rel.strip_prefix('/')?;
    if trimmed.is_empty()
        || trimmed.contains('\\')
        || trimmed.split('/').any(|s| matches!(s, "" | "." | ".."))
    {
        return None;
    }
    let bytes = read_bounded(&resources.join("areal-gui").join(trimmed), MAX_FILE_BYTES).ok()?;
    // 开发夹具允许缺少清单；存在清单时必须有当前文件的有效摘要。
    let raw = match read_bounded(&resources.join("build-provenance.json"), 4 * 1024 * 1024) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(bytes),
        Err(_) => return None,
    };
    let manifest: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let expected = manifest["sha256"]
        .get(format!("areal-gui/{trimmed}"))?
        .as_str()?;
    (format!("{:x}", Sha256::digest(&bytes)) == expected).then_some(bytes)
}

/// 按需启动 Mode A 回环静态资源监听；窗口关闭释放全部租约后自动停止。
pub fn port() -> Result<u16, String> {
    let mut state = lock_state();
    if let Some(server) = &state.server {
        return Ok(server.port);
    }
    let resources = resolve_resources_dir().map_err(str::to_owned)?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "bind_failed".to_owned())?;
    let port = listener
        .local_addr()
        .map_err(|_| "bind_failed".to_owned())?
        .port();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = stop.clone();
    std::thread::Builder::new()
        .name("nsh-mode-a-assets".into())
        .spawn(move || {
            for stream in listener.incoming() {
                if worker_stop.load(Ordering::Acquire) {
                    break;
                }
                match stream {
                    Ok(mut stream) => {
                        let _ = serve(&mut stream, port, &resources);
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(25)),
                }
            }
        })
        .map_err(|_| "spawn_failed".to_owned())?;
    state.server = Some(ServerHandle { port, stop });
    Ok(port)
}

fn parse(head: &str, port: u16) -> Option<&str> {
    let mut lines = head.strip_suffix("\r\n\r\n")?.split("\r\n");
    let path = lines
        .next()?
        .strip_prefix("GET ")?
        .strip_suffix(" HTTP/1.1")?;
    if !path.starts_with('/')
        || path.contains(['%', '\\', '#', ' '])
        || path
            .split('/')
            .skip(1)
            .any(|s| matches!(s, "" | "." | ".."))
    {
        return None;
    }
    let mut headers = BTreeMap::new();
    for line in lines {
        let (key, value) = line.split_once(':')?;
        if key.is_empty()
            || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            || value.bytes().any(|c| c < 32 || c == 127)
            || headers
                .insert(key.to_ascii_lowercase(), value.trim())
                .is_some()
        {
            return None;
        }
    }
    if headers.get("host")? != &format!("127.0.0.1:{port}")
        || headers
            .get("origin")
            .is_some_and(|origin| *origin != format!("http://127.0.0.1:{port}"))
        || !matches!(*headers.get("sec-fetch-site")?, "none" | "same-origin")
        || ["cookie", "transfer-encoding", "content-length", "upgrade"]
            .iter()
            .any(|k| headers.contains_key(*k))
    {
        return None;
    }
    Some(path)
}

fn mime(path: &str) -> Option<&'static str> {
    Some(match path.rsplit_once('.')?.1 {
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "bcmap" | "pfb" | "bin" => "application/octet-stream",
        _ => return None,
    })
}

fn headers(status: u16, mime: &str, len: usize, host: Option<u16>) -> String {
    let csp = host
        .map(|port| {
            format!(
                "Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src ws://127.0.0.1:{port}; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n"
            )
        })
        .unwrap_or_default();
    format!(
        "HTTP/1.1 {status} Response\r\nConnection: close\r\nContent-Length: {len}\r\nContent-Type: {mime}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nCross-Origin-Resource-Policy: same-origin\r\nCross-Origin-Opener-Policy: same-origin\r\n{csp}\r\n"
    )
}

fn read_head<'a>(
    stream: &mut TcpStream,
    buf: &'a mut [u8],
    deadline: Instant,
) -> std::io::Result<Option<&'a str>> {
    let mut n = 0usize;
    while n < buf.len() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(remaining))?;
        let read = stream.read(&mut buf[n..])?;
        if read == 0 {
            break;
        }
        let start = n.saturating_sub(3);
        n += read;
        if let Some(offset) = buf[start..n].windows(4).position(|w| w == b"\r\n\r\n") {
            if start + offset + 4 != n {
                return Ok(None);
            }
            return Ok(std::str::from_utf8(&buf[..n]).ok());
        }
    }
    Ok(None)
}

fn serve(stream: &mut TcpStream, port: u16, resources: &Path) -> std::io::Result<()> {
    let mut buf = [0; 8192];
    let head = read_head(stream, &mut buf, Instant::now() + Duration::from_secs(3))?;
    stream.set_write_timeout(Some(Duration::from_millis(500)))?;
    let mut empty = |status| stream.write_all(headers(status, "text/plain", 0, None).as_bytes());
    let Some(path) = head.and_then(|s| parse(s, port)) else {
        return empty(403);
    };
    let state = lock_state();
    let epoch = state.epoch;
    let Some(parent) = state.parent.as_ref() else {
        return empty(503);
    };
    if path == "/favicon.ico" {
        return empty(204);
    }
    let html = state.leases.values().any(|p| p == path);
    let (name, mime_type, host) = if html {
        ("/index.html", "text/html; charset=utf-8", Some(parent.port))
    } else if let Some(mime_type) = mime(path).filter(|_| !path.contains('?')) {
        (path, mime_type, None)
    } else {
        return empty(404);
    };
    drop(state);
    let Some(body) = load_file_on_demand(resources, name) else {
        return empty(404);
    };
    stream.write_all(headers(200, mime_type, body.len(), host).as_bytes())?;
    for chunk in body.chunks(65536) {
        if lock_state().epoch != epoch {
            break;
        }
        stream.write_all(chunk)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    static SERIAL: Mutex<()> = Mutex::new(());

    fn parent() -> Parent {
        Parent {
            handle: "a".into(),
            connection: "parent".into(),
            host: "host".into(),
            generation: "g1".into(),
            port: 43210,
        }
    }

    #[test]
    fn fetch_metadata_vectors() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../../schemas/surface-v2-contract-vectors.json"
        ))
        .unwrap();
        for r in rows {
            let metadata = r["headers"]["Sec-Fetch-Site"]
                .as_str()
                .map(|v| format!("Sec-Fetch-Site: {v}\r\n"))
                .unwrap_or_default();
            let request = format!("GET /bots HTTP/1.1\r\nHost: 127.0.0.1:45123\r\n{metadata}\r\n");
            assert_eq!(parse(&request, 45123).is_none(), r["stage"] == "asset");
        }
        for bad in [
            "Cookie: id=x",
            "Sec-Fetch-Site: none",
            "Host: 127.0.0.1:45123",
            "Transfer-Encoding: chunked",
        ] {
            assert!(
                parse(
                    &format!(
                        "GET /bots HTTP/1.1\r\nHost: 127.0.0.1:45123\r\nSec-Fetch-Site: none\r\n{bad}\r\n\r\n"
                    ),
                    45123
                )
                .is_none()
            );
        }
    }

    #[test]
    fn on_demand_server_stops_when_last_lease_drops() {
        let _guard = SERIAL.lock().unwrap();
        let base = std::env::temp_dir().join(format!("nsh-ondemand-{}", std::process::id()));
        let root = base.join("areal-gui");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("index.html"), "on-demand").unwrap();
        let digest = format!("{:x}", Sha256::digest(b"on-demand"));
        std::fs::write(
            base.join("build-provenance.json"),
            format!(r#"{{"sha256":{{"areal-gui/index.html":"{digest}"}}}}"#),
        )
        .unwrap();
        let loaded = load_file_on_demand(&base, "/index.html").unwrap();
        assert_eq!(loaded, b"on-demand");
        let manifest = base.join("build-provenance.json");
        for invalid in [
            "{",
            "{}",
            r#"{"sha256":{}}"#,
            r#"{"sha256":{"areal-gui/index.html":"wrong"}}"#,
        ] {
            std::fs::write(&manifest, invalid).unwrap();
            assert!(load_file_on_demand(&base, "/index.html").is_none());
        }
        std::fs::remove_file(&manifest).unwrap();
        assert_eq!(
            load_file_on_demand(&base, "/index.html").unwrap(),
            b"on-demand"
        );
        std::os::unix::fs::symlink("missing", &manifest).unwrap();
        assert!(load_file_on_demand(&base, "/index.html").is_none());
        let lease = arm(parent(), "/bots".into());
        assert_eq!(lock_state().leases.len(), 1);
        drop(lease);
        assert!(lock_state().leases.is_empty());
        assert!(lock_state().server.is_none());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn release_if_idle_cleans_up_listener_only_when_no_lease_exists() {
        let _guard = SERIAL.lock().unwrap();
        let base = std::env::temp_dir().join(format!("nsh-idle-release-{}", std::process::id()));
        let root = base.join("areal-gui");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("index.html"), "idle-release").unwrap();
        unsafe { std::env::set_var("AREAL_NSH_ASSET_FIXTURE", &base) };
        disarm(None);
        let bound = port().unwrap();
        assert!(bound > 0);
        assert!(lock_state().server.is_some());
        assert!(lock_state().leases.is_empty());
        // 尚无租约时，注册/arm 失败路径调用 release_if_idle 立即关闭监听。
        release_if_idle();
        assert!(lock_state().server.is_none());
        // 已有活跃租约时，release_if_idle 不得干扰其他管理窗的监听。
        let _bound2 = port().unwrap();
        let lease = arm(parent(), "/bots".into());
        release_if_idle();
        assert!(lock_state().server.is_some());
        drop(lease);
        assert!(lock_state().server.is_none());
        unsafe { std::env::remove_var("AREAL_NSH_ASSET_FIXTURE") };
        std::fs::remove_dir_all(&base).unwrap();
    }
}
