//! 同 UID 和进程绑定的原生父连接。控制令牌和 ownerNonce 始终留在 Rust。
use std::sync::{Arc, Mutex, mpsc};
pub(crate) mod lifecycle;
use areal_protocol::local::{
    BindingProof, control_socket_path, hello_matches, paths_match, peer_matches,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
        io::AsRawFd,
        net::UnixStream,
    },
    path::{Path, PathBuf},
    time::Duration,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn private(meta: &fs::Metadata) -> bool {
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
}
fn read(path: &Path) -> Result<Value> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !private(&meta) || !meta.is_file() {
        return Err("unsafe descriptor".into());
    }
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err("oversize descriptor".into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}
fn field<'a>(obj: &'a Value, k: &str) -> Result<&'a str> {
    obj[k]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing field".into())
}
fn boot_uuid() -> Result<String> {
    let mut bytes = [0u8; 64];
    let mut len = bytes.len();
    if unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            bytes.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    } != 0
    {
        return Err("boot identity unavailable".into());
    }
    Ok(std::str::from_utf8(&bytes[..len])?
        .trim_end_matches('\0')
        .to_ascii_lowercase())
}

fn socket() -> Result<(BufReader<UnixStream>, Value, Value)> {
    let home = env::var_os("AREAL_HARNESS_SERVICE_HOME")
        .or_else(|| env::var_os("AREAL_HARNESS_HOME"))
        .map(PathBuf::from)
        .unwrap_or(env::home_dir().ok_or("home")?.join(".areal"));
    if !home.is_absolute() {
        return Err("home".into());
    }
    for dir in [&home, &home.join("host")] {
        let meta = fs::symlink_metadata(dir)?;
        if !meta.is_dir() || !private(&meta) {
            return Err("unsafe directory".into());
        }
    }
    let dir = home.canonicalize()?.join("host");
    let binding = read(&dir.join("auth-binding.json"))?;
    let desc = &binding["identity"];
    let lock = fs::symlink_metadata(home.join("host.lock"))?;
    let token = read(&dir.join("auth.json"))?;
    let user = unsafe { libc::geteuid() };
    let proof = BindingProof::deserialize(&binding).map_err(|_| "invalid binding")?;
    let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    if !lock.is_file()
        || !private(&lock)
        || !proof.owner_matches(user, (lock.dev(), lock.ino()))
        || !proof.credentials_match(
            &boot_uuid()?,
            &digest(token.as_str().ok_or("auth")?.as_bytes()),
        )
    {
        return Err("invalid binding".into());
    }
    let path = control_socket_path(&dir, user, digest);
    let parent = path.parent().ok_or("socket directory")?;
    if parent != dir {
        let fallback = fs::symlink_metadata(parent)?;
        if !fallback.is_dir() || !private(&fallback) {
            return Err("unsafe socket directory".into());
        }
    }
    let meta = fs::symlink_metadata(&path)?;
    if desc["version"] != 1
        || !paths_match(
            &dir,
            &path,
            Path::new(field(desc, "socketPath")?),
            Path::new(field(desc, "authFile")?),
        )
        || !private(&meta)
        || !meta.file_type().is_socket()
    {
        return Err("invalid socket".into());
    }
    let stream = UnixStream::connect(path)?;
    let (mut uid, mut gid) = (0, 0);
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
        return Err("peer".into());
    }
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of_val(&pid) as libc::socklen_t;
    if unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    } != 0
        || !peer_matches(
            user,
            u32::deserialize(&desc["pid"]).map_err(|_| "invalid Host peer")?,
            uid,
            Some(pid),
        )
    {
        return Err("invalid Host peer".into());
    }
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    Ok((BufReader::new(stream), desc.clone(), token))
}
fn control_frame(io: &mut impl BufRead) -> Result<Value> {
    let mut line = String::new();
    io.take(16 << 20).read_line(&mut line)?;
    if !line.ends_with('\n') {
        return Err("Incomplete or oversized control response".into());
    }
    Ok(serde_json::from_str(&line)?)
}

fn control_result(io: &mut BufReader<UnixStream>, method: &str, params: Value) -> Result<Value> {
    writeln!(
        io.get_mut(),
        "{}",
        json!({"version": 1, "id": method, "method": method, "params": params})
    )?;
    let frame = control_frame(io)?;
    if let Some(code) = frame["error"]["code"].as_str() {
        return Err(code.to_owned().into());
    }
    if frame["version"] != 1 || frame["id"] != method || frame["error"].is_object() {
        return Err("control request failed".into());
    }
    frame
        .get("result")
        .cloned()
        .ok_or_else(|| "missing control result".into())
}

fn control_rpc(
    io: &mut BufReader<UnixStream>,
    desc: &Value,
    method: &str,
    params: Value,
) -> Result<Value> {
    let result = control_result(io, method, params)?;
    if !hello_matches(&result, field(desc, "hostId")?, field(desc, "generation")?) {
        return Err("identity".into());
    }
    Ok(result)
}

fn control() -> Result<Value> {
    control_query(None, None)
}

fn control_query(observe: Option<&str>, managed: Option<bool>) -> Result<Value> {
    let (mut io, desc, token) = socket()?;
    let hello = control_rpc(
        &mut io,
        &desc,
        "hello",
        json!({"protocolVersions":[1],"capabilities":["projects","stopOperations","stopBlockersV1","stopDiagnosticsV1","lifecycleV2","browserNativeV1","nativeDesktopV2"],"authToken":token}),
    )?;
    if let Some(generation) = observe {
        if hello["generation"] != generation {
            return Ok(json!("changed"));
        }
        if !lifecycle::supports_stop(&hello["capabilities"]) {
            return Ok(json!(""));
        }
        let stop = control_rpc(&mut io, &desc, "host.stopState", json!({}))?;
        return Ok(stop["state"].clone());
    }
    let mut ep = control_rpc(&mut io, &desc, "web.endpoint", json!({}))?;
    ep["localCapabilities"] = hello["capabilities"].clone();
    ep["pid"] = hello["pid"].clone();
    ep["appRunId"] = hello["appRunId"].clone();
    ep["executableDigest"] = hello["executableDigest"].clone();
    ep["ownerKind"] = json!(lifecycle::owner_kind(&hello, managed));
    let origin = field(&ep, "origin")?;
    let port = origin
        .strip_prefix("http://127.0.0.1:")
        .ok_or("origin")?
        .parse::<u16>()?;
    if port == 0
        || origin != format!("http://127.0.0.1:{port}")
        || ep["websocketUrl"] != format!("ws://127.0.0.1:{port}/host/socket")
    {
        return Err("origin".into());
    }
    Ok(ep)
}

// 控制 RPC 串行写入，独立读取事件，不能把异步通知当作命令回执。
struct Control {
    writer: UnixStream,
    replies: mpsc::Receiver<Value>,
    events: Arc<Mutex<std::collections::VecDeque<Value>>>,
    nonce: String,
    generation: String,
}
impl Drop for Control {
    fn drop(&mut self) {
        let _ = self.writer.shutdown(std::net::Shutdown::Both);
    }
}
impl Control {
    fn start(mut io: BufReader<UnixStream>, hello: &Value) -> Result<Self> {
        let nonce = field(hello, "ownerNonce")?.to_owned();
        let generation = field(hello, "generation")?.to_owned();
        let writer = io.get_ref().try_clone()?;
        writer.set_read_timeout(None)?;
        let (tx, replies) = mpsc::sync_channel(1);
        let events = Arc::new(Mutex::new(std::collections::VecDeque::new()));
        let queue = events.clone();
        std::thread::spawn(move || {
            while let Ok(frame) = control_frame(&mut io) {
                if frame["version"] != 1 {
                    break;
                }
                if let Some(method) = frame["method"].as_str() {
                    if matches!(method, "host.notice" | "host.shellSettings.changed") {
                        let Ok(mut q) = queue.lock() else { break };
                        if q.len() >= 128 {
                            q.clear();
                            q.push_back(json!({"method":"resync"}));
                        }
                        q.push_back(frame);
                    }
                } else if tx.send(frame).is_err() {
                    break;
                }
            }
            if let Ok(mut q) = queue.lock() {
                q.push_back(json!({"method":"disconnected"}));
            }
        });
        Ok(Self {
            writer,
            replies,
            events,
            nonce,
            generation,
        })
    }
    fn call(&mut self, method: &str, mut params: Value) -> Result<Value> {
        if !params.is_object()
            || params
                .get("expectedGeneration")
                .is_some_and(|g| g != &self.generation)
        {
            return Err("generationMismatch".into());
        }
        if matches!(
            method,
            "web.ticket" | "providers.revealKey" | "lifecycle.read" | "terminals.settle"
        ) {
            params["ownerNonce"] = json!(self.nonce);
        }
        if matches!(
            method,
            "web.ticket"
                | "providers.revealKey"
                | "lifecycle.read"
                | "terminals.settle"
                | "host.shellSettings.read"
                | "host.sessionEnv.names"
                | "projectless.summary"
                | "host.sessionEnv.replace"
        ) {
            params["expectedGeneration"] = json!(self.generation);
        }
        writeln!(
            self.writer,
            "{}",
            json!({"version":1,"id":method,"method":method,"params":params})
        )?;
        let Ok(frame) = self.replies.recv_timeout(Duration::from_secs(60)) else {
            // 丢响应后不能让下一次同名请求收到前一个回执。
            let _ = self.writer.shutdown(std::net::Shutdown::Both);
            return Err("Host response unavailable".into());
        };
        if frame["id"] != method {
            return Err("Unexpected Host response".into());
        }
        if let Some(code) = frame["error"]["code"].as_str() {
            return Err(code.to_owned().into());
        }
        frame
            .get("result")
            .cloned()
            .ok_or_else(|| "Missing Host response".into())
    }
    fn refresh_env(&mut self) -> Result<bool> {
        let names = self.call("host.sessionEnv.names", json!({}))?;
        if names["configurationError"] == true {
            return Ok(false);
        }
        let mut values = serde_json::Map::new();
        for name in names["names"]
            .as_array()
            .ok_or("Missing environment names")?
        {
            let name = name.as_str().ok_or("Invalid environment name")?;
            if let Ok(value) = env::var(name)
                && !value.is_empty()
            {
                values.insert(name.into(), json!(value));
            }
        }
        if self.call("host.sessionEnv.replace", json!({"credentials":values}))?["accepted"] != true
        {
            return Err("Environment rejected".into());
        }
        Ok(true)
    }
}
type Parents = std::collections::BTreeMap<String, (Arc<Mutex<Control>>, super::assets::Parent)>;
static PARENTS: std::sync::Mutex<Parents> = std::sync::Mutex::new(Parents::new());

fn lock_parents() -> std::sync::MutexGuard<'static, Parents> {
    PARENTS.lock().unwrap_or_else(|poison| {
        let mut parents = poison.into_inner();
        super::assets::disarm(None);
        parents.clear();
        PARENTS.clear_poison();
        parents
    })
}

pub fn confirm(handle: &str, connection: String) -> bool {
    let mut parents = lock_parents();
    let Some((_, parent)) = parents.get_mut(handle) else {
        return false;
    };
    if !parent.connection.is_empty() || connection.is_empty() {
        return false;
    }
    parent.connection = connection;
    super::assets::disarm(None);
    parents.retain(|key, (_, p)| key == handle || p.connection.is_empty());
    true
}

pub fn lease(
    connection: &str,
    host: &str,
    generation: &str,
    origin: &str,
    path: String,
) -> std::result::Result<super::assets::Lease, String> {
    let parents = lock_parents();
    let (_, parent) = parents
        .values()
        .find(|(_, p)| {
            !connection.is_empty()
                && p.connection == connection
                && p.host == host
                && p.generation == generation
                && origin == format!("http://127.0.0.1:{}", p.port)
        })
        .ok_or("parent_changed")?;
    Ok(super::assets::arm(parent.clone(), path))
}

pub fn release_parent(handle: &str) {
    let mut parents = lock_parents();
    super::assets::disarm(Some(handle));
    parents.remove(handle);
}

pub fn close_parents() {
    let mut parents = lock_parents();
    super::assets::disarm(None);
    parents.clear();
}

fn ticket() -> std::result::Result<String, String> {
    let run = || -> Result<String> {
        let ep = lifecycle::endpoint()?;
        let (mut io, desc, token) = socket()?;
        let hello = control_rpc(
            &mut io,
            &desc,
            "hello",
            json!({"protocolVersions":[1],"authToken":token,
            "capabilities":["nativeDesktopV2","projects","stopOperations","lifecycleV2","browserNativeV1","browserRuntimeV1"]}),
        )?;
        if !hello_matches(&hello, field(&ep, "hostId")?, field(&ep, "generation")?)
            || !hello["capabilities"]
                .as_array()
                .is_some_and(|c| c.iter().any(|v| v == "nativeDesktopV2"))
        {
            return Err("Native Host changed".into());
        }
        let mut control = Control::start(io, &hello)?;
        let snapshot = control.call("host.shellSettings.read", json!({}))?;
        let ready = control.refresh_env()?;
        let mut ticket = control.call("web.ticket", json!({"origin":"areal-nsh://app"}))?;
        if ticket["origin"] != "areal-nsh://app"
            || ["hostId", "generation", "websocketUrl"]
                .iter()
                .any(|k| ticket[k] != ep[k])
            || snapshot["generation"] != ep["generation"]
        {
            return Err("Foreign native ticket".into());
        }
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let handle = NEXT
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            .to_string();
        let parent = super::assets::Parent {
            handle: handle.clone(),
            host: field(&ep, "hostId")?.into(),
            generation: field(&ep, "generation")?.into(),
            port: field(&ep, "origin")?
                .strip_prefix("http://127.0.0.1:")
                .ok_or("origin")?
                .parse()?,
            connection: String::new(),
        };
        lock_parents().insert(handle.clone(), (Arc::new(Mutex::new(control)), parent));
        ticket["nativeParent"] = json!(handle);
        ticket["principal"] = json!("local-desktop");
        ticket["localCapabilities"] = hello["capabilities"].clone();
        ticket["shellSettings"] = snapshot;
        ticket["configurationError"] = json!(!ready);
        for k in ["origin", "ownerKind", "restartAvailable", "restartRequired"] {
            ticket[k] = ep[k].clone();
        }
        Ok(ticket.to_string())
    };
    run().map_err(|e| e.to_string())
}
pub async fn settings(
    host: String,
    generation: String,
    connection: String,
    method: String,
    raw: String,
) -> std::result::Result<String, String> {
    let (tx, rx) = futures_channel::oneshot::channel();
    std::thread::spawn(move || {
        let run = || -> Result<String> {
            const ALLOWED: &[&str] = &[
                "web.ticket",
                "terminals.settle",
                "host.shellSettings.read",
                "host.sessionEnv.names",
                "lifecycle.read",
                "projectless.summary",
                "native.events",
                "native.refreshEnv",
                "providers.revealKey",
                "subscription.read",
                "subscription.command",
                "subscription.handoff",
                "host.operation",
                "browser.runtime.status",
                "browser.runtime.install",
                "browser.runtime.import",
                "browser.runtime.cancel",
                "browser.runtime.prune",
                "host.updateStatus",
                "host.update",
                "remote.read",
                "remote.replace",
                "remote.acquire",
                "remote.gateway.replace",
                "remote.gateway.state",
                "remote.gateway.status",
                "remote.gateway.subscribe",
                "remote.gateway.control",
                "remote.gateway.handoff",
                "web.devices",
                "web.approve",
                "web.revoke",
                "web.endpoint",
            ];
            if !ALLOWED.contains(&method.as_str()) {
                return Err("unexpected method".into());
            }

            let mut params: Value = serde_json::from_str(&raw)?;
            let parent = lock_parents()
                .values()
                .find(|(_, p)| {
                    p.host == host
                        && p.generation == generation
                        && !connection.is_empty()
                        && p.connection == connection
                })
                .map(|(c, _)| Arc::clone(c))
                .ok_or("Native parent changed")?;
            let mut c = parent.lock().map_err(|_| "Native parent unavailable")?;
            if method == "native.events" {
                let mut q = c.events.lock().map_err(|_| "Host events unavailable")?;
                if q.back()
                    .is_some_and(|event| event["method"] == "disconnected")
                {
                    return Err("Native control channel disconnected".into());
                }
                return Ok(json!(q.drain(..).collect::<Vec<_>>()).to_string());
            }
            if method == "native.refreshEnv" {
                return Ok(json!({"configurationError":!c.refresh_env()?}).to_string());
            }
            if method == "web.ticket" {
                if params["projectId"].as_str().is_none_or(str::is_empty)
                    || params.get("windowEpoch").is_none()
                    || params.get("clientInstanceId").is_none()
                {
                    return Err("Missing terminal window".into());
                }
                params["origin"] = json!("areal-nsh://app");
            }
            Ok(c.call(&method, params)?.to_string())
        };
        let _ = tx.send(run().map_err(|e| e.to_string()));
    });
    rx.await.map_err(|_| "Host unavailable")?
}
pub async fn connect() -> std::result::Result<String, String> {
    let (tx, rx) = futures_channel::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(ticket());
    });
    rx.await.map_err(|_| "Host unavailable")?
}
