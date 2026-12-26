//! 只连接已运行的 Host。控制通道只查询公开端点，浏览器授权独立完成。
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use core_foundation::{base::TCFType, string::CFString};
use p256::ecdsa::Signature;
use security_framework::{
    access_control::{ProtectionMode, SecAccessControl},
    item::{ItemClass, ItemSearchOptions, KeyClass, Location, Reference, SearchResult},
    key::{Algorithm, GenerateKeyOptions, KeyType, SecKey, Token},
};
use security_framework_sys::{
    access_control::kSecAccessControlPrivateKeyUsage,
    item::{kSecAttrTokenID, kSecAttrTokenIDSecureEnclave},
};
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

const LABEL: &str = "org.areal.harness.nsh.host.p256";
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

fn endpoint() -> Result<Value> {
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
    if !lock.is_file()
        || !private(&lock)
        || binding["bootUUID"] != boot_uuid()?
        || binding["uid"] != unsafe { libc::geteuid() }
        || binding["lock"] != json!([lock.dev(), lock.ino()])
        || binding["tokenDigest"] != format!("{:x}", Sha256::digest(token.as_str().ok_or("auth")?))
    {
        return Err("invalid binding".into());
    }
    let auth = dir.join("auth.json");
    let mut path = dir.join("control.sock");
    if path.as_os_str().as_encoded_bytes().len() >= 104 {
        path = PathBuf::from(format!(
            "/tmp/areal-{}/{:x}.sock",
            unsafe { libc::geteuid() },
            Sha256::digest(dir.as_os_str().as_encoded_bytes())
        ));
    }
    let meta = fs::symlink_metadata(&path)?;
    if desc["version"] != 1
        || desc["authFile"] != json!(auth)
        || desc["socketPath"] != json!(path)
        || !private(&meta)
        || !meta.file_type().is_socket()
    {
        return Err("invalid socket".into());
    }
    let stream = UnixStream::connect(path)?;
    let (mut uid, mut gid) = (0, 0);
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0
        || uid != unsafe { libc::geteuid() }
    {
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
        || pid <= 0
        || desc["pid"] != pid
    {
        return Err("invalid Host peer".into());
    }
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    let mut io = BufReader::new(stream);
    let mut call = |method: &str, params: Value| -> Result<Value> {
        writeln!(
            io.get_mut(),
            "{}",
            json!({"version":1,"id":method,"method":method,"params":params})
        )?;
        let mut line = String::new();
        io.by_ref().take(1048576).read_line(&mut line)?;
        let frame: Value = serde_json::from_str(&line)?;
        let result = &frame["result"];
        if frame["version"] != 1
            || frame["id"] != method
            || field(result, "hostId")? != field(desc, "hostId")?
            || field(result, "generation")? != field(desc, "generation")?
        {
            return Err("identity".into());
        }
        Ok(result.clone())
    };
    call(
        "hello",
        json!({"protocolVersions":[1],"capabilities":["projects"],"authToken":token}),
    )?;
    let ep = call("web.endpoint", json!({}))?;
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
fn persistent_key() -> Result<SecKey> {
    match ItemSearchOptions::new()
        // 过渡：到 0.2.0 删此查询适配，改用直接指定数据保护钥匙串的接口。
        .ignore_legacy_keychains()
        .class(ItemClass::key())
        .key_class(KeyClass::private())
        .label(LABEL)
        .load_refs(true)
        .search()
    {
        Ok(mut items) => match items.pop() {
            Some(SearchResult::Ref(Reference::Key(k))) => {
                let attrs = k.attributes();
                let token = unsafe { CFString::wrap_under_get_rule(kSecAttrTokenID) };
                let enclave =
                    unsafe { CFString::wrap_under_get_rule(kSecAttrTokenIDSecureEnclave) };
                if !attrs
                    .find(token.as_CFTypeRef().cast())
                    .is_some_and(|value| unsafe {
                        core_foundation::base::CFEqual(*value, enclave.as_CFTypeRef()) != 0
                    })
                {
                    return Err("unexpected key token".into());
                }
                Ok(k)
            }
            _ => Err("key".into()),
        },
        Err(e) if e.code() == -25300 => SecKey::new(
            GenerateKeyOptions::default()
                .set_key_type(KeyType::ec())
                .set_size_in_bits(256)
                .set_label(LABEL)
                .set_token(Token::SecureEnclave)
                .set_access_control(SecAccessControl::create_with_protection(
                    Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
                    kSecAccessControlPrivateKeyUsage,
                )?)
                .set_location(Location::DataProtectionKeychain),
        )
        .map_err(|_| "key creation".into()),
        Err(_) => Err("keychain".into()),
    }
}
fn exchange(
    ep: Value,
    public: &[u8],
    sign: impl FnOnce(&[u8]) -> Result<Signature>,
) -> Result<String> {
    let origin = field(&ep, "origin")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .into();
    let post = |method: &str, body: Value| -> Result<Value> {
        let mut response = agent
            .post(format!("{origin}/host/auth/{method}"))
            .header("Origin", origin)
            .header("Content-Type", "application/json")
            .send(body.to_string().as_bytes())?;
        if !response.status().is_success() {
            return Err("auth".into());
        }
        Ok(response.body_mut().with_config().limit(16384).read_json()?)
    };
    let public = B64.encode(public);
    let challenge = post("challenge", json!({"publicKey":public}))?;
    if challenge["state"] == "pending" {
        return Ok(json!({"requestId":field(&challenge,"requestId")?}).to_string());
    }
    let host = field(&ep, "hostId")?;
    let nonce = field(&challenge, "nonce")?;
    if challenge["hostId"] != host || challenge["state"] != "challenge" {
        return Err("identity".into());
    }
    let signature = sign(format!("{host}\n{nonce}\n{origin}").as_bytes())?;
    let mut ticket = post(
        "ticket",
        json!({"publicKey":public,"nonce":nonce,"signature":B64.encode(signature.to_bytes())}),
    )?;
    for k in ["origin", "hostId", "generation", "websocketUrl"] {
        if ticket[k] != ep[k] {
            return Err("foreign ticket".into());
        }
    }
    ticket["principal"] = json!(public);
    Ok(ticket.to_string())
}
fn ticket() -> std::result::Result<String, String> {
    let ep = endpoint().map_err(|_| "Start AReaL Host and reconnect")?;
    // 隔离测试进程使用临时密钥，禁止读写用户钥匙串。
    static DEVICE: std::sync::OnceLock<SecKey> = std::sync::OnceLock::new();
    if DEVICE.get().is_none() {
        let key = if cfg!(feature = "isolated-verification") {
            SecKey::new(
                GenerateKeyOptions::default()
                    .set_key_type(KeyType::ec())
                    .set_size_in_bits(256),
            )
            .map_err(|_| "Fixture key unavailable")?
        } else {
            persistent_key().map_err(|_| "Secure Enclave key unavailable")?
        };
        let _ = DEVICE.set(key);
    }
    let key = DEVICE.get().ok_or("Missing device key")?;
    let public = key
        .public_key()
        .and_then(|k| k.external_representation())
        .ok_or("Missing public key")?;
    exchange(ep, public.bytes(), |message| {
        let der = key
            .create_signature(Algorithm::ECDSASignatureMessageX962SHA256, message)
            .map_err(|_| "sign")?;
        Ok(Signature::from_der(&der)?)
    })
    .map_err(|_| "Host authentication failed".into())
}
pub async fn connect() -> std::result::Result<String, String> {
    let (tx, rx) = futures_channel::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(ticket());
    });
    rx.await.map_err(|_| "Host unavailable")?
}
