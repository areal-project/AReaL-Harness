//! 系统凭据调用在同一可执行文件的独立进程中执行；事务与回执仍由 Host 持有。
use crate::wire::error;
use anyhow::{Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Write},
    os::unix::{ffi::OsStringExt, fs::MetadataExt},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{
            net::UnixStream,
            process::{CommandExt, ExitStatusExt},
        },
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_STEP: Duration = Duration::from_millis(100);

#[derive(Serialize, Deserialize)]
#[serde(tag = "operation", deny_unknown_fields)]
pub(crate) enum Request {
    Read {
        entry: String,
        interaction_allowed: bool,
    },
    ReadBatch {
        inspect_only: bool,
        entries: Vec<String>,
        interaction_allowed: bool,
    },
    CheckMaster,
    Authorize {
        entries: Vec<String>,
    },
    Write {
        entry: String,
        value: Value,
    },
    #[cfg(test)]
    Hold,
    #[cfg(test)]
    Hang,
    #[cfg(test)]
    ReplyThenHang,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Authority {
    #[serde(skip)]
    unreaped_writers: Arc<Mutex<BTreeMap<String, Child>>>,
    #[serde(skip)]
    executable: Option<(PathBuf, u64, u64)>,
    #[serde(skip)]
    build: Option<(PathBuf, Vec<u8>)>,
    host_id: String,
    generation: String,
    token: String,
}
impl Authority {
    // 线程返回不代表助手已退出。仅在内核确认退出后才允许根据该条目的缺失结算。
    fn writer_exited(&self, entry: &str) -> bool {
        let mut children = self.unreaped_writers.lock().unwrap();
        if let Some(child) = children.get_mut(entry) {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                return false;
            }
            children.remove(entry);
        }
        true
    }

    pub(crate) fn new(identity: &crate::HostIdentity, token: &str) -> Self {
        let executable = std::env::current_exe().ok().and_then(|path| {
            let stat = path.metadata().ok()?;
            Some((path, stat.dev(), stat.ino()))
        });
        let build = crate::staged_runtime::resources().and_then(|resources| {
            let path = resources.join("host-build.json");
            let identity = std::fs::read(&path).ok()?;
            Some((path, identity))
        });
        Self {
            unreaped_writers: Default::default(),
            executable,
            build,
            host_id: identity.host_id.clone(),
            generation: identity.generation.clone(),
            token: token.into(),
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Invocation {
    authority: Authority,
    request: Request,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    status: i32,
    // A stored JSON null is a completed revocation, distinct from an absent entry.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_value"
    )]
    value: Option<Value>,
    diagnostic: Option<String>,
}

fn present_value<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

fn write_all_with_deadline(
    channel: &mut UnixStream,
    mut data: &[u8],
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Result<bool> {
    while !data.is_empty() {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) || Instant::now() >= deadline {
            return Ok(false);
        }
        match channel.write(data) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "credential helper closed channel during write",
                )
                .into());
            }
            Ok(n) => data = &data[n..],
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Ok(true)
}

fn read_exact_with_deadline(
    channel: &mut UnixStream,
    mut buf: &mut [u8],
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Result<bool> {
    while !buf.is_empty() {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) || Instant::now() >= deadline {
            return Ok(false);
        }
        match channel.read(buf) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "credential helper closed channel before replying",
                )
                .into());
            }
            Ok(n) => {
                let (_, rest) = buf.split_at_mut(n);
                buf = rest;
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Ok(true)
}

fn send_with_deadline(
    channel: &mut UnixStream,
    value: &impl Serialize,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Result<bool> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(
        bytes.len() <= crate::wire::MAX_FRAME,
        "credential frame exceeds limit"
    );
    let header = (bytes.len() as u32).to_be_bytes();
    if !write_all_with_deadline(channel, &header, deadline, cancel)? {
        return Ok(false);
    }
    write_all_with_deadline(channel, &bytes, deadline, cancel)
}

fn receive_with_deadline<T: serde::de::DeserializeOwned>(
    channel: &mut UnixStream,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
    stage: &mut &'static str,
) -> Result<Option<T>> {
    *stage = "read-header";
    let mut length = [0; 4];
    if !read_exact_with_deadline(channel, &mut length, deadline, cancel)? {
        return Ok(None);
    }
    let length = u32::from_be_bytes(length) as usize;
    ensure!(
        length <= crate::wire::MAX_FRAME,
        "credential frame exceeds limit"
    );
    *stage = "read-body";
    let mut bytes = vec![0; length];
    if !read_exact_with_deadline(channel, &mut bytes, deadline, cancel)? {
        return Ok(None);
    }
    *stage = "decode";
    // 解码错误不附带输入，避免秘密进入诊断。
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| error("storageLocked", "invalid credential helper response"))
}

fn send(channel: &mut UnixStream, value: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(
        bytes.len() <= crate::wire::MAX_FRAME,
        "credential frame exceeds limit"
    );
    channel.write_all(&(bytes.len() as u32).to_be_bytes())?;
    channel.write_all(&bytes)?;
    Ok(())
}

fn receive<T: serde::de::DeserializeOwned>(channel: &mut UnixStream) -> Result<T> {
    let mut length = [0; 4];
    channel.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!(
        length <= crate::wire::MAX_FRAME,
        "credential frame exceeds limit"
    );
    let mut bytes = vec![0; length];
    channel.read_exact(&mut bytes)?;
    // 解码错误不附带输入，避免秘密进入诊断。
    serde_json::from_slice(&bytes)
        .map_err(|_| error("storageLocked", "invalid credential helper response"))
}
fn spawn(owner: Option<&File>) -> Result<(Child, UnixStream)> {
    let (parent, child) = UnixStream::pair()?;
    let channel_fd = child.as_raw_fd();
    let owner_fd = owner.map(AsRawFd::as_raw_fd).unwrap_or(-1);
    let mut command = Command::new(std::env::current_exe()?);
    #[cfg(not(test))]
    command.args([
        "host",
        "credential-io",
        "--channel-fd",
        &channel_fd.to_string(),
        "--owner-fd",
        &owner_fd.to_string(),
    ]);
    #[cfg(test)]
    command
        .args([
            "--exact",
            "credential_io::tests::helper_entry",
            "--ignored",
            "--nocapture",
        ])
        .env("AREAL_TEST_CREDENTIAL_CHANNEL", channel_fd.to_string())
        .env("AREAL_TEST_CREDENTIAL_OWNER", owner_fd.to_string());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // 仅在 fork 后的子进程取消这两个 fd 的 CLOEXEC；父进程标志不变。
    unsafe {
        command.pre_exec(move || {
            for fd in [channel_fd, owner_fd].into_iter().filter(|fd| *fd >= 0) {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let process = command.spawn().map_err(|cause| {
        if cause.kind() == std::io::ErrorKind::NotFound {
            error(
                "credentialHostRestartRequired",
                "Host executable was replaced or removed on disk; restart the background Host",
            )
        } else {
            cause.into()
        }
    })?;
    drop(child);
    Ok((process, parent))
}

#[cfg(test)]
pub(crate) fn execute(
    owner: Option<&File>,
    authority: Option<&Authority>,
    request: Request,
) -> Result<Option<Value>> {
    execute_with_cancel(owner, authority, request, None)
}

pub(crate) fn execute_with_cancel(
    owner: Option<&File>,
    authority: Option<&Authority>,
    request: Request,
    cancel: Option<&AtomicBool>,
) -> Result<Option<Value>> {
    let timeout = match &request {
        Request::Read {
            interaction_allowed: true,
            ..
        }
        | Request::ReadBatch {
            interaction_allowed: true,
            ..
        }
        | Request::Authorize { .. } => DEFAULT_INTERACTIVE_TIMEOUT,
        Request::Read {
            interaction_allowed: false,
            ..
        } => DEFAULT_READ_TIMEOUT,
        Request::ReadBatch {
            interaction_allowed: false,
            ..
        } => Duration::from_secs(8),
        Request::CheckMaster => DEFAULT_READ_TIMEOUT,
        Request::Write { .. } => DEFAULT_WRITE_TIMEOUT,
        #[cfg(test)]
        Request::Hold | Request::Hang | Request::ReplyThenHang => DEFAULT_READ_TIMEOUT,
    };
    execute_with_options(owner, authority, request, timeout, cancel)
}

/// 将子进程退出回收纳入同一截止时间与取消信号，只有真正拿到内核 `ExitStatus`（退出证明）才允许返回。
fn reap_helper_with_deadline(
    child: &mut Child,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Result<(std::process::ExitStatus, bool)> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok((status, false));
        }
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    match child.kill() {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::InvalidInput => {}
        Err(err) => return Err(err.into()),
    }
    let status = child.wait()?;
    Ok((status, true))
}

fn channel_failure(
    stage: &'static str,
    cause: &anyhow::Error,
    status: std::process::ExitStatus,
    forced: bool,
) -> String {
    // 只取枚举和数值。原错误可能包含凭据、响应或路径，通道中断也没有可信的 Keychain OSStatus。
    let category = match cause.downcast_ref::<std::io::Error>() {
        Some(io) => format!("{:?} errno={:?}", io.kind(), io.raw_os_error()),
        None => "invalid-frame".into(),
    };
    format!(
        "stage={stage} category={category} {}",
        exit_detail(status, forced)
    )
}

fn exit_detail(status: std::process::ExitStatus, forced: bool) -> String {
    let exit = if forced {
        "unobserved".into()
    } else {
        status.to_string()
    };
    format!(
        "preKill={exit} forced={forced} exit={:?} signal={:?}",
        status.code(),
        status.signal()
    )
}

pub(crate) fn execute_with_options(
    owner: Option<&File>,
    authority: Option<&Authority>,
    request: Request,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<Option<Value>> {
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(error(
            "storageBusy",
            "Host credential operation cancelled during shutdown",
        ));
    }
    let owner =
        owner.ok_or_else(|| error("storageLocked", "credential access requires the Host owner"))?;
    let authority = authority.ok_or_else(|| {
        error(
            "storageLocked",
            "credential access requires Host authentication",
        )
    })?;
    let is_write = matches!(request, Request::Write { .. });
    if let Request::Read { entry, .. } | Request::Write { entry, .. } = &request {
        ensure!(
            authority.writer_exited(entry),
            error("outcomeUnknown", "credential writer exit unconfirmed")
        );
    }
    // 覆盖安装后旧 Host 不再派生新版凭据助手，包括等待用户确认重启期间。
    if crate::staged_runtime::verify_group("areal-core/bin/areal").is_err()
        || !authority
            .executable
            .as_ref()
            .is_some_and(|(path, dev, ino)| {
                path.metadata()
                    .is_ok_and(|s| (s.dev(), s.ino()) == (*dev, *ino))
            })
        || authority
            .build
            .as_ref()
            .is_some_and(|(path, build)| std::fs::read(path).as_ref().ok() != Some(build))
    {
        return Err(error(
            "credentialHostRestartRequired",
            "restart Desktop after replacing the running Host",
        ));
    }
    let (mut child, mut channel) = spawn(Some(owner))?;
    let _ = channel.set_read_timeout(Some(POLL_STEP));
    let _ = channel.set_write_timeout(Some(POLL_STEP));
    let deadline = Instant::now() + timeout;

    let mut stage = "send";
    let invocation = Invocation {
        authority: authority.clone(),
        request,
    };
    let response = match send_with_deadline(&mut channel, &invocation, deadline, cancel) {
        Ok(true) => receive_with_deadline::<Reply>(&mut channel, deadline, cancel, &mut stage),
        Ok(false) => Ok(None),
        Err(cause) => Err(cause),
    };

    drop(channel);
    // EOF 可能略早于退出。限于原预算等一次轮询周期，区分自主退出与父进程强制回收。
    let exit_deadline = if response.is_err() {
        deadline.min(Instant::now() + POLL_STEP)
    } else {
        deadline
    };
    let exit = reap_helper_with_deadline(&mut child, exit_deadline, cancel);
    if exit.is_err()
        && let Request::Write { entry, .. } = invocation.request
    {
        authority
            .unreaped_writers
            .lock()
            .unwrap()
            .insert(entry, child);
    }
    finish_helper(response, exit, stage, is_write, cancel)
}

fn finish_helper(
    response: Result<Option<Reply>>,
    exit: Result<(std::process::ExitStatus, bool)>,
    stage: &'static str,
    is_write: bool,
    cancel: Option<&AtomicBool>,
) -> Result<Option<Value>> {
    // 即使收到回包，缺少正常退出证明时也不能断言写入未生效。只核对原收据，不能重放。
    let (exit_code, guidance) = if is_write {
        ("outcomeUnknown", "; inspect original operation receipt")
    } else {
        ("storageLocked", "")
    };
    let (status, forced) = exit.map_err(|_| {
        let context = match &response {
            Ok(Some(_)) => "after reply",
            Ok(None) => "after timeout",
            Err(_) => "after channel error",
        };
        error(
            exit_code,
            format!("credential helper exit could not be verified {context}{guidance}"),
        )
    })?;
    match response {
        Ok(Some(reply)) => {
            if forced {
                crate::fault_events::record_and_log(
                    if is_write {
                        "credentialWriteExitTimeout"
                    } else {
                        "credentialReadExitTimeout"
                    },
                    "host.credential_io",
                    "helper",
                    "credential-io",
                    false,
                );
                return if is_write {
                    Err(error(
                        "outcomeUnknown",
                        "credential write helper hung after replying and was terminated; inspect original operation receipt",
                    ))
                } else {
                    Err(error(
                        "storageTimeout",
                        "credential helper hung after replying and was terminated",
                    ))
                };
            }
            ensure!(
                status.success(),
                error(
                    exit_code,
                    format!(
                        "credential helper exited unsuccessfully (stage=exit category=unsuccessful {}){guidance}",
                        exit_detail(status, false)
                    )
                )
            );
            reply_value(reply)
        }
        Ok(None) => {
            crate::fault_events::record_and_log(
                if is_write {
                    "credentialWriteTimeout"
                } else {
                    "credentialReadTimeout"
                },
                "host.credential_io",
                "helper",
                "credential-io",
                false,
            );
            let category = if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                "cancelled"
            } else {
                "timeout"
            };
            let detail = format!(
                "stage={stage} category={category} {}",
                exit_detail(status, forced)
            );
            if is_write {
                // 写入可能已在钥匙串生效：保留 UNKNOWN，绝不伪装为未写入。
                Err(error(
                    "outcomeUnknown",
                    format!(
                        "credential write helper timed out or was cancelled ({detail}); inspect original operation receipt"
                    ),
                ))
            } else {
                Err(error(
                    "storageTimeout",
                    format!("credential helper timed out or was cancelled ({detail})"),
                ))
            }
        }
        Err(cause) => {
            let detail = channel_failure(stage, &cause, status, forced);
            if is_write {
                Err(error(
                    "outcomeUnknown",
                    format!(
                        "credential write helper channel failed ({detail}); inspect original operation receipt"
                    ),
                ))
            } else {
                Err(error(
                    "storageLocked",
                    format!("credential helper result is unavailable ({detail})"),
                ))
            }
        }
    }
}

/// 主密钥只用来封装凭据，不直接当口令；明文永远不落盘。
pub(crate) const MASTER_KEY_BYTES: usize = 32;
const SEAL_TAG_BYTES: usize = 16;
const SEAL_NONCE_BYTES: usize = 12;
const ENVELOPE_INVALID: i32 = -2;
const EXECUTABLE_MISMATCH: i32 = -3;
const STORAGE_MISSING: i32 = -4;
const MAX_BATCH_ENTRIES: usize = 64;

#[derive(Debug)]
pub(crate) struct EnvelopeInvalid(&'static str);

impl std::fmt::Display for EnvelopeInvalid {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for EnvelopeInvalid {}

fn seal(key: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let unbound = ring::aead::UnboundKey::new(&ring::aead::AES_256_GCM, key)
        .map_err(|_| error("storageLocked", "invalid credential master key"))?;
    let mut nonce = [0u8; SEAL_NONCE_BYTES];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce)
        .map_err(|_| error("storageLocked", "credential nonce unavailable"))?;
    let mut sealed = plaintext.to_vec();
    ring::aead::LessSafeKey::new(unbound)
        .seal_in_place_append_tag(
            ring::aead::Nonce::assume_unique_for_key(nonce),
            ring::aead::Aad::empty(),
            &mut sealed,
        )
        .map_err(|_| error("storageLocked", "credential encryption failed"))?;
    let mut out = Vec::with_capacity(SEAL_NONCE_BYTES + sealed.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

fn unseal(key: &[u8], sealed: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        sealed.len() > SEAL_NONCE_BYTES + SEAL_TAG_BYTES,
        EnvelopeInvalid("credential envelope is truncated")
    );
    let (nonce, body) = sealed.split_at(SEAL_NONCE_BYTES);
    let mut nonce_bytes = [0u8; SEAL_NONCE_BYTES];
    nonce_bytes.copy_from_slice(nonce);
    let unbound = ring::aead::UnboundKey::new(&ring::aead::AES_256_GCM, key)
        .map_err(|_| error("storageLocked", "invalid credential master key"))?;
    let mut body = body.to_vec();
    let plaintext = ring::aead::LessSafeKey::new(unbound)
        .open_in_place(
            ring::aead::Nonce::assume_unique_for_key(nonce_bytes),
            ring::aead::Aad::empty(),
            &mut body,
        )
        .map_err(|_| EnvelopeInvalid("credential envelope failed authentication"))?;
    Ok(plaintext.to_vec())
}

fn reply_value(response: Reply) -> Result<Option<Value>> {
    match response.status {
        0 => Ok(response.value),
        -25293 => Err(error(
            "storageAuthorizationRequired",
            "Keychain authorization does not permit this application identity (OSStatus -25293); authorize access or re-enter the credential",
        )),
        ENVELOPE_INVALID => Err(error(
            "envelopeCorrupted",
            response
                .diagnostic
                .unwrap_or_else(|| "credential envelope could not be verified".into()),
        )
        .context(EnvelopeInvalid("credential envelope could not be verified"))),
        EXECUTABLE_MISMATCH => Err(error(
            "credentialHostRestartRequired",
            response.diagnostic.unwrap_or_else(|| {
                "Host executable was replaced on disk; restart the background Host".into()
            }),
        )),
        STORAGE_MISSING => Err(error(
            "storageMissing",
            response
                .diagnostic
                .unwrap_or_else(|| "credential master key is missing".into()),
        )),
        -1 => Err(error(
            "storageLocked",
            response
                .diagnostic
                .unwrap_or_else(|| "Host credential access failed".into()),
        )),
        status => Err(error(
            "storageLocked",
            format!("Host Keychain access failed (OSStatus {status})"),
        )),
    }
}

pub(crate) fn parse_batch_reply(
    value: Option<Value>,
) -> Result<std::collections::BTreeMap<String, Result<Option<Value>>>> {
    let entries = value
        .and_then(|value| value.as_object().cloned())
        .ok_or_else(|| error("storageLocked", "invalid credential batch response"))?;
    let mut parsed = std::collections::BTreeMap::new();
    for (entry, item) in entries {
        let reply: Reply = serde_json::from_value(item)
            .map_err(|_| error("storageLocked", "invalid credential batch item"))?;
        parsed.insert(entry, reply_value(reply));
    }
    Ok(parsed)
}

fn credential_reply(result: Result<Option<Value>>) -> Reply {
    match result {
        Ok(value) => Reply {
            status: 0,
            value,
            diagnostic: None,
        },
        Err(cause) => {
            if let Some(invalid) = cause.downcast_ref::<EnvelopeInvalid>() {
                return Reply {
                    status: ENVELOPE_INVALID,
                    value: None,
                    diagnostic: Some(invalid.to_string()),
                };
            }
            // 仅凭据模块主动生成的说明可跨进程；文件系统错误可能带本机路径。
            let known = cause.downcast_ref::<crate::wire::Error>();
            Reply {
                status: if known.is_some_and(|error| error.code == "storageAuthorizationRequired") {
                    -25293
                } else if known.is_some_and(|error| error.code == "credentialHostRestartRequired") {
                    EXECUTABLE_MISMATCH
                } else if known.is_some_and(|error| error.code == "storageMissing") {
                    STORAGE_MISSING
                } else {
                    -1
                },
                value: None,
                diagnostic: known.map(|error| error.message.clone()),
            }
        }
    }
}

fn authenticate(channel: &UnixStream, owner: &File, authority: &Authority) -> Result<PathBuf> {
    let mut uid = 0;
    let mut gid = 0;
    ensure!(
        unsafe { libc::getpeereid(channel.as_raw_fd(), &mut uid, &mut gid) } == 0
            && uid == unsafe { libc::geteuid() },
        "invalid credential helper peer"
    );
    let mut peer = 0i32;
    let mut length = std::mem::size_of::<i32>() as libc::socklen_t;
    ensure!(
        unsafe {
            libc::getsockopt(
                channel.as_raw_fd(),
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                (&mut peer as *mut i32).cast(),
                &mut length,
            )
        } == 0,
        "credential helper peer identity unavailable"
    );
    let mut path = [0u8; libc::PATH_MAX as usize];
    ensure!(
        unsafe { libc::fcntl(owner.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } == 0,
        "credential owner path unavailable"
    );
    let end = path
        .iter()
        .position(|byte| *byte == 0)
        .ok_or_else(|| error("storageLocked", "invalid credential owner path"))?;
    let path = PathBuf::from(std::ffi::OsString::from_vec(path[..end].to_vec()));
    ensure!(
        path.file_name().is_some_and(|name| name == "host.lock"),
        "credential owner is not a Host lock"
    );
    let home = path
        .parent()
        .ok_or_else(|| error("storageLocked", "missing credential owner home"))?
        .to_owned();
    ensure!(
        home.canonicalize()? == home,
        "credential owner home is not canonical"
    );
    for directory in [&home, &home.join("host")] {
        let meta = std::fs::symlink_metadata(directory)?;
        ensure!(
            meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0,
            "invalid credential owner directory"
        );
    }
    let named = storage::open_private(&path, false)?;
    let original = owner.metadata()?;
    let current = named.metadata()?;
    ensure!(
        original.is_file()
            && original.uid() == uid
            && original.mode() & 0o077 == 0
            && original.dev() == current.dev()
            && original.ino() == current.ino(),
        "credential owner file identity changed"
    );
    // 原锁已被持有，且此 fd 必须共享那一 open-file description；仅打开相同路径不够。
    ensure!(
        named
            .try_lock_exclusive()
            .is_err_and(|cause| cause.kind() == std::io::ErrorKind::WouldBlock),
        "credential owner is not locked"
    );
    owner.try_lock_exclusive().map_err(|_| {
        error(
            "storageLocked",
            "credential owner is not the inherited lock",
        )
    })?;
    let binding: crate::auth_binding::Binding =
        storage::read(&home.join("host/auth-binding.json"))?;
    let identity = binding.verify(&home, owner, &authority.token)?;
    ensure!(
        identity.version == crate::VERSION
            && identity.pid == peer as u32
            && identity.host_id == authority.host_id
            && identity.generation == authority.generation
            && identity.auth_file == home.join("host/auth.json"),
        "credential Host identity changed"
    );
    let expected: String = storage::read(&identity.auth_file)?;
    ensure!(
        bool::from(expected.as_bytes().ct_eq(authority.token.as_bytes())),
        "credential Host authentication failed"
    );
    binding.check_executable()?;
    let mut executable = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    ensure!(
        unsafe {
            libc::proc_pidpath(
                peer,
                executable.as_mut_ptr().cast(),
                executable.len() as u32,
            )
        } > 0,
        "credential Host executable unavailable"
    );
    let end = executable
        .iter()
        .position(|byte| *byte == 0)
        .ok_or_else(|| error("storageLocked", "invalid Host executable"))?;
    if PathBuf::from(std::ffi::OsString::from_vec(executable[..end].to_vec())).canonicalize()?
        != std::env::current_exe()?.canonicalize()?
    {
        return Err(error(
            "credentialHostRestartRequired",
            "Host executable was replaced on disk; restart the background Host",
        ));
    }
    Ok(home)
}

pub(crate) fn entry_is_owned(home: &Path, entry: &str) -> Result<bool> {
    crate::wire::request_id(entry)?;
    for directory in [
        "provider-setups",
        "vault-operations",
        "vault-slots",
        "remote-operations",
        "imports",
    ] {
        let root = home.join("host").join(directory);
        let meta = match std::fs::symlink_metadata(&root) {
            Ok(meta) => meta,
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => continue,
            Err(cause) => return Err(cause.into()),
        };
        ensure!(
            meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
            "invalid credential evidence directory"
        );
        for candidate in std::fs::read_dir(&root)? {
            let candidate = candidate?;
            let path = if directory == "imports" {
                let meta = candidate.file_type()?;
                ensure!(!meta.is_symlink(), "invalid credential evidence link");
                if !meta.is_dir() {
                    continue;
                }
                candidate.path().join("record.json")
            } else {
                if candidate
                    .path()
                    .extension()
                    .is_none_or(|extension| extension != "json")
                {
                    continue;
                }
                candidate.path()
            };
            let Some(record) = (match storage::read_json::<Value>(&path) {
                Ok(record) => record,
                Err(_) => continue,
            }) else {
                continue;
            };
            let owned = if directory == "provider-setups" {
                path.file_stem().and_then(|v| v.to_str()).is_some_and(|id| {
                    crate::workbench_owner::setup::setup_owns_entry(home, id, entry)
                })
            } else if directory == "imports" {
                record["vaultReceipts"].as_array().is_some_and(|receipts| {
                    receipts.iter().any(|receipt| receipt["entryId"] == entry)
                })
            } else {
                record["entryId"] == entry
            };
            if owned {
                return Ok(true);
            }
        }
    }
    Ok(
        storage::read_json::<Value>(&home.join("host/remote-state.json"))
            .ok()
            .flatten()
            .is_some_and(|state| state["entryId"] == entry),
    )
}

/// 内部 CLI 入口；继承描述符、Host 认证和持久 entry 证据共同限制凭据访问。
pub fn run(channel_fd: i32, owner_fd: i32) -> Result<()> {
    ensure!(
        channel_fd > 2 && owner_fd > 2 && owner_fd != channel_fd,
        "invalid credential helper descriptors"
    );
    let mut kind = 0i32;
    let mut length = std::mem::size_of::<i32>() as libc::socklen_t;
    ensure!(
        unsafe {
            libc::getsockopt(
                channel_fd,
                libc::SOL_SOCKET,
                libc::SO_TYPE,
                (&mut kind as *mut i32).cast(),
                &mut length,
            )
        } == 0
            && kind == libc::SOCK_STREAM,
        "credential helper requires a private socket"
    );
    let mut channel = unsafe { UnixStream::from_raw_fd(channel_fd) };
    // 继承原 open-file description；不能重新打开或显式 unlock，否则会提前解除共享锁。
    let owner = unsafe { File::from_raw_fd(owner_fd) };
    run_with_authenticator(&mut channel, &owner, authenticate)
}

fn run_with_authenticator<F>(channel: &mut UnixStream, owner: &File, auth: F) -> Result<()>
where
    F: FnOnce(&UnixStream, &File, &Authority) -> Result<PathBuf>,
{
    let invocation: Invocation = receive(channel)?;
    let home = match auth(channel, owner, &invocation.authority) {
        Ok(home) => home,
        // 已通过 peer/lock/token 鉴权后仅因磁盘可执行文件被替换失败，必须把明确错误码回传给父进程，
        // 不能直接 ? 退出导致父进程误判为 storageLocked（钥匙串已锁定）。
        Err(cause)
            if cause
                .downcast_ref::<crate::wire::Error>()
                .is_some_and(|err| err.code == "credentialHostRestartRequired") =>
        {
            return send(channel, &credential_reply(Err(cause)));
        }
        Err(cause) => return Err(cause),
    };
    let service = master_key_service(&home);
    match &invocation.request {
        Request::CheckMaster => {}
        Request::Read { entry, .. } | Request::Write { entry, .. } => ensure!(
            entry_is_owned(&home, entry)?,
            "credential entry has no Host admission evidence"
        ),
        Request::ReadBatch { entries, .. } => ensure!(
            entries.len() <= MAX_BATCH_ENTRIES,
            "credential batch exceeds limit"
        ),
        Request::Authorize { entries } => {
            ensure!(
                entries.len() <= MAX_BATCH_ENTRIES,
                "credential batch exceeds limit"
            );
            for entry in entries {
                ensure!(
                    entry_is_owned(&home, entry)?,
                    "credential entry has no Host admission evidence"
                );
            }
        }
        #[cfg(test)]
        Request::Hold | Request::Hang | Request::ReplyThenHang => {}
    }
    let request = invocation.request;
    let response = match request {
        Request::CheckMaster => {
            let _interaction =
                security_framework::os::macos::keychain::SecKeychain::disable_user_interaction()?;
            credential_reply(master_key(&home, &service, false).map(|_| None))
        }
        Request::Read {
            entry,
            interaction_allowed,
        } => {
            let _interaction = if interaction_allowed {
                None
            } else {
                Some(
                    security_framework::os::macos::keychain::SecKeychain::disable_user_interaction(
                    )?,
                )
            };
            credential_reply(read_sealed(&home, &service, &entry))
        }
        Request::ReadBatch {
            entries,
            inspect_only,
            interaction_allowed,
        } => {
            let _interaction = if interaction_allowed {
                None
            } else {
                Some(
                    security_framework::os::macos::keychain::SecKeychain::disable_user_interaction(
                    )?,
                )
            };
            credential_reply(read_sealed_batch(&home, &service, &entries, inspect_only).map(Some))
        }
        Request::Authorize { entries } => {
            credential_reply(authorize_sealed(&home, &service, &entries).map(Some))
        }
        Request::Write { entry, value } => {
            let bytes = serde_json::to_vec(&value)?;
            credential_reply(write_sealed(&home, &service, &entry, &bytes).map(|()| None))
        }
        #[cfg(test)]
        Request::Hold => {
            send(
                channel,
                &Reply {
                    status: 0,
                    value: None,
                    diagnostic: None,
                },
            )?;
            let _: Value = receive(channel)?;
            Reply {
                status: 0,
                value: None,
                diagnostic: None,
            }
        }
        #[cfg(test)]
        Request::Hang => loop {
            std::thread::sleep(Duration::from_secs(60));
        },
        #[cfg(test)]
        Request::ReplyThenHang => {
            send(
                channel,
                &Reply {
                    status: 0,
                    value: None,
                    diagnostic: None,
                },
            )?;
            loop {
                std::thread::sleep(Duration::from_secs(60));
            }
        }
    };
    send(channel, &response)
}

/// 主密钥仍受系统 Keychain ACL 保护；加密文件不会绕过授权。
/// 发行 Host 使用固定签名标识，旧身份的条目仍须显式授权后才能迁移。
fn master_key_service(home: &Path) -> String {
    format!(
        "org.areal.credential.v1.{}",
        storage::digest(home.as_os_str().as_encoded_bytes())
    )
}

pub(crate) fn sealed_path(home: &Path, entry: &str) -> PathBuf {
    home.join("host/vault-sealed").join(format!("{entry}.bin"))
}

pub(crate) fn sealed_credentials_exist(home: &Path) -> Result<bool> {
    let directory = home.join("host/vault-sealed");
    match std::fs::read_dir(directory) {
        Ok(entries) => {
            for entry in entries {
                if entry?
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "bin")
                {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(cause) => Err(cause.into()),
    }
}

fn master_key(home: &Path, service: &str, create: bool) -> Result<[u8; MASTER_KEY_BYTES]> {
    // 多个凭据 helper 共用一把主密钥，首次创建必须串行化。
    let lock = storage::open_private(&home.join("host/vault-master.lock"), true)?;
    lock.lock_exclusive()?;
    match security_framework::passwords::get_generic_password(service, "master") {
        Ok(bytes) => {
            let key: [u8; MASTER_KEY_BYTES] = bytes.as_slice().try_into().map_err(|_| {
                error(
                    "storageLocked",
                    "credential master key has an unexpected length",
                )
            })?;
            Ok(key)
        }
        Err(cause) if cause.code() == -25300 => {
            ensure!(
                create && !sealed_credentials_exist(home)?,
                error(
                    "storageMissing",
                    "credential master key is missing; existing encrypted credentials require recovery"
                )
            );
            let mut key = [0u8; MASTER_KEY_BYTES];
            ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut key)
                .map_err(|_| error("storageLocked", "credential master key unavailable"))?;
            security_framework::passwords::set_generic_password(service, "master", &key).map_err(
                |cause| match cause.code() {
                    -25293 => error(
                        "storageAuthorizationRequired",
                        "Keychain authorization does not permit creating the credential master key",
                    ),
                    code => error(
                        "storageLocked",
                        format!("Keychain master key write failed ({code})"),
                    ),
                },
            )?;
            Ok(key)
        }
        Err(cause) if cause.code() == -25293 => Err(error(
            "storageAuthorizationRequired",
            "Keychain authorization does not permit reading the credential master key",
        )),
        Err(cause) => Err(error(
            "storageLocked",
            format!("Keychain master key read failed ({})", cause.code()),
        )),
    }
}

fn read_sealed(home: &Path, service: &str, entry: &str) -> Result<Option<Value>> {
    if storage::read_bytes(&sealed_path(home, entry))?.is_none() {
        // 迁移：旧版把每个凭据直接存成一条 keychain 条目。读到就搬到加密文件并删除旧条目，
        // 之后不再依赖绑定二进制路径的 ACL。旧条目读不出（含授权失败）时保持原状，
        // 交由上层呈现待恢复，不在这里静默丢弃。
        // 过渡：到 0.2.0 删；0.1.23 升级窗口内校验密文读回后才删除旧 Keychain 项。
        return match legacy_secret(home, entry) {
            Ok(Some(bytes)) => {
                let value: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| error("storageLocked", "invalid stored credential"))?;
                // 只有加密文件确认可读回才删除旧条目；迁移中途失败时旧条目仍在。
                if write_sealed(home, service, entry, &bytes).is_ok()
                    && read_sealed_file(home, service, entry)? == Some(value.clone())
                {
                    let _ = security_framework::passwords::delete_generic_password(
                        // 过渡：到 0.2.0 删；0.1.23 升级窗口内校验密文读回后才删除旧 Keychain 项。
                        &legacy_service(home),
                        entry,
                    );
                }
                Ok(Some(value))
            }
            Ok(None) => Ok(None),
            Err(cause) => Err(cause),
        };
    };
    read_sealed_file(home, service, entry)
}

/// 只读加密文件，不回退旧条目；迁移校验与正常读取共用这一条解密路径。
fn read_sealed_file(home: &Path, service: &str, entry: &str) -> Result<Option<Value>> {
    let Some(sealed) = storage::read_bytes(&sealed_path(home, entry))? else {
        return Ok(None);
    };
    let key = master_key(home, service, false)?;
    unseal_json(&key, &sealed).map(Some)
}

fn unseal_json(key: &[u8; MASTER_KEY_BYTES], sealed: &[u8]) -> Result<Value> {
    let plaintext = unseal(key, sealed)?;
    serde_json::from_slice(&plaintext).map_err(|_| {
        error("envelopeCorrupted", "invalid stored credential")
            .context(EnvelopeInvalid("stored credential JSON is invalid"))
    })
}

/// 批量读取只需查一次主密钥，单条密文损坏不连累同批其他凭据。
fn read_sealed_batch(
    home: &Path,
    service: &str,
    entries: &[String],
    inspect_only: bool,
) -> Result<Value> {
    read_batch_with_key(home, service, entries, inspect_only, || {
        master_key(home, service, false)
    })
}

#[cfg(test)]
pub(crate) fn seed_sealed(
    home: &Path,
    key: &[u8; 32],
    entry: &str,
    value: &Value,
) -> Result<PathBuf> {
    let path = sealed_path(home, entry);
    storage::private_dir(path.parent().unwrap())?;
    storage::write_bytes(&path, &seal(key, &serde_json::to_vec(value)?)?)?;
    Ok(path)
}

pub(crate) fn read_batch_with_key(
    home: &Path,
    service: &str,
    entries: &[String],
    inspect_only: bool,
    key: impl FnOnce() -> Result<[u8; MASTER_KEY_BYTES]>,
) -> Result<Value> {
    let cached_key = std::cell::LazyCell::new(key);
    let mut results = serde_json::Map::new();
    for entry in entries {
        let sealed = entry_is_owned(home, entry).and_then(|owned| {
            ensure!(owned, "credential entry has no Host admission evidence");
            storage::read_bytes(&sealed_path(home, entry))
        });
        let reply = match sealed {
            Err(cause) => credential_reply(Err(cause)),
            Ok(Some(sealed)) => match &*cached_key {
                Ok(key) => credential_reply(unseal_json(key, &sealed).map(Some)),
                Err(cause) => {
                    let err = cause.downcast_ref::<crate::wire::Error>();
                    credential_reply(Err(error(
                        err.map_or("storageLocked", |e| e.code),
                        "credential master key unavailable",
                    )))
                }
            },
            // SQLite 导入和重置预检只读，不重封或删除旧钥匙串项。
            Ok(None) if inspect_only => {
                credential_reply(legacy_secret(home, entry).and_then(|value| {
                    value
                        .map(|bytes| {
                            serde_json::from_slice(&bytes).map_err(|_| {
                                error("envelopeCorrupted", "invalid stored credential")
                            })
                        })
                        .transpose()
                }))
            }
            Ok(None) => credential_reply(read_sealed(home, service, entry)),
        };
        results.insert(entry.clone(), serde_json::to_value(reply)?);
    }
    Ok(Value::Object(results))
}

/// 显式交互式授权或解锁钥匙串；不返回任何明文凭据。
fn authorize_sealed(home: &Path, service: &str, entries: &[String]) -> Result<Value> {
    if sealed_credentials_exist(home)? {
        let _ = master_key(home, service, false)?;
    }
    for entry in entries {
        if storage::read_bytes(&sealed_path(home, entry))?.is_none() {
            // 过渡期旧版 Keychain 项顺带借本次显式授权完成读取与迁移。
            let _ = read_sealed(home, service, entry)?;
        }
    }
    Ok(serde_json::json!({"authorized": true}))
}

/// 旧版条目按「Home + 每凭据一条」存放，只为迁移读取。
// 过渡：到 0.2.0 删；0.1.23 升级窗口内校验密文读回后才删除旧 Keychain 项。
fn legacy_service(home: &Path) -> String {
    format!(
        "org.areal.host.v1.{}",
        storage::digest(home.as_os_str().as_encoded_bytes())
    )
}

// 过渡：到 0.2.0 删；0.1.23 升级窗口内校验密文读回后才删除旧 Keychain 项。
fn legacy_secret(home: &Path, entry: &str) -> Result<Option<Vec<u8>>> {
    match security_framework::passwords::get_generic_password(&legacy_service(home), entry) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(cause) if cause.code() == -25300 => Ok(None),
        Err(cause) if cause.code() == -25293 => Err(error(
            "storageAuthorizationRequired",
            "Keychain authorization does not permit migrating the stored credential",
        )),
        Err(cause) => Err(error(
            "storageLocked",
            // 过渡：到 0.2.0 删；0.1.23 升级窗口内校验密文读回后才删除旧 Keychain 项。
            format!("Keychain legacy read failed ({})", cause.code()),
        )),
    }
}

fn write_sealed(home: &Path, service: &str, entry: &str, bytes: &[u8]) -> Result<()> {
    let key = master_key(home, service, true)?;
    let sealed = seal(&key, bytes)?;
    let directory = home.join("host/vault-sealed");
    storage::private_dir(&directory)?;
    std::fs::File::open(home.join("host"))?.sync_all()?;
    storage::write_bytes(&sealed_path(home, entry), &sealed)?;
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
#[path = "../tests/host_boundary/signed_fixture.rs"]
mod signed_fixture;

#[cfg(test)]
mod tests {
    use super::*;
    use fs2::FileExt;

    // Host and helper must execute the same inode for peer authentication.
    // Re-enter the test itself before taking the owner lock.
    #[cfg(target_os = "macos")]
    fn run_signed() -> bool {
        let source = std::env::current_exe().unwrap();
        if source.file_name().unwrap() == "signed-fixture" {
            return false;
        }
        let dir = tempfile::tempdir().unwrap();
        let binary = signed_fixture::executable(&source, dir.path());
        if binary == source {
            return false;
        }
        let test = std::thread::current();
        let output = Command::new(binary)
            .args(["--exact", test.name().unwrap()])
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{output:?}"
        );
        true
    }

    struct Fixture {
        root: tempfile::TempDir,
        owner: File,
        authority: Authority,
    }
    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let home = storage::prepare_host_home(root.path()).unwrap();
            storage::private_dir(&home.join("host")).unwrap();
            let owner = storage::open_private(&home.join("host.lock"), true).unwrap();
            owner.try_lock_exclusive().unwrap();
            let identity = crate::HostIdentity {
                version: crate::VERSION,
                host_id: uuid::Uuid::new_v4().to_string(),
                generation: uuid::Uuid::new_v4().to_string(),
                socket_path: storage::control_socket(&home.join("host")).unwrap(),
                auth_file: home.join("host/auth.json"),
                pid: std::process::id(),
                executable_version: "fixture".into(),
                executable_digest: None,
            };
            storage::write(
                &home.join("host/auth-binding.json"),
                &crate::auth_binding::Binding::new(&identity, &owner, "synthetic-auth").unwrap(),
            )
            .unwrap();
            storage::write(&identity.auth_file, &"synthetic-auth").unwrap();
            Self {
                root,
                owner,
                authority: Authority::new(&identity, "synthetic-auth"),
            }
        }
        fn held(&self, owner: Option<&File>, authority: Authority) -> bool {
            let (mut child, mut channel) = spawn(owner).unwrap();
            let sent = send(
                &mut channel,
                &Invocation {
                    authority,
                    request: Request::Hold,
                },
            );
            let response = sent
                .and_then(|()| receive::<Reply>(&mut channel))
                .and_then(reply_value);
            if response.is_ok() {
                send(&mut channel, &Value::Null).unwrap();
                let _: Reply = receive(&mut channel).unwrap();
            }
            drop(channel);
            let status = child.wait().unwrap();
            response.is_ok() && status.success()
        }
    }

    #[test]
    fn helper_request_cannot_name_foreign_keychain_service() {
        assert!(serde_json::from_value::<Request>(serde_json::json!({
            "operation":"Read", "service":"unrelated.application", "entry":uuid::Uuid::new_v4().to_string(), "interaction_allowed":false
        })).is_err());
    }

    #[test]
    fn helper_rejects_unlocked_arbitrary_owner() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let fixture = Fixture::new();
        let owner =
            storage::open_private(&fixture.root.path().join("not-a-host.lock"), true).unwrap();
        assert!(!fixture.held(Some(&owner), fixture.authority.clone()));
        assert!(!fixture.held(None, fixture.authority.clone()));
        let reopened =
            storage::open_private(&fixture.root.path().join("host.lock"), false).unwrap();
        assert!(!fixture.held(Some(&reopened), fixture.authority.clone()));
        assert!(fixture.held(Some(&fixture.owner), fixture.authority.clone()));
        FileExt::unlock(&fixture.owner).unwrap();
        assert!(!fixture.held(Some(&fixture.owner), fixture.authority.clone()));
    }

    #[test]
    fn helper_rejects_changed_generation_authentication_and_unrecorded_entry() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let fixture = Fixture::new();
        assert!(fixture.held(Some(&fixture.owner), fixture.authority.clone()));
        let mut stale = fixture.authority.clone();
        stale.generation = uuid::Uuid::new_v4().to_string();
        assert!(!fixture.held(Some(&fixture.owner), stale));
        let mut wrong = fixture.authority.clone();
        wrong.token = "wrong-token".into();
        assert!(!fixture.held(Some(&fixture.owner), wrong));
        assert!(
            execute(
                Some(&fixture.owner),
                Some(&fixture.authority),
                Request::Read {
                    entry: uuid::Uuid::new_v4().to_string(),
                    interaction_allowed: false
                }
            )
            .is_err()
        );
        assert!(
            execute(
                Some(&fixture.owner),
                Some(&fixture.authority),
                Request::Write {
                    entry: uuid::Uuid::new_v4().to_string(),
                    value: serde_json::json!({"synthetic": true})
                }
            )
            .is_err()
        );
        let path = fixture.root.path().join("host/auth-binding.json");
        let original: Value = storage::read(&path).unwrap();
        for (key, value) in [
            ("bootUUID", serde_json::json!(uuid::Uuid::new_v4())),
            ("lock", serde_json::json!([0, 0])),
            ("executable", serde_json::json!([0, 0])),
            ("uid", serde_json::json!(u32::MAX)),
        ] {
            let mut binding = original.clone();
            binding[key] = value;
            storage::write(&path, &binding).unwrap();
            assert!(
                !fixture.held(Some(&fixture.owner), fixture.authority.clone()),
                "{key}"
            );
        }
        storage::write(&path, &original).unwrap();
        let mut identity: crate::auth_binding::Binding = storage::read(&path).unwrap();
        identity.identity.pid = 0;
        storage::write(&path, &identity).unwrap();
        assert!(!fixture.held(Some(&fixture.owner), fixture.authority.clone()));
    }

    #[test]
    fn helper_entry_scope_accepts_only_durable_vault_migration_and_remote_records() {
        let fixture = Fixture::new();
        let home = fixture.root.path();
        for directory in ["vault-operations", "vault-slots", "remote-operations"] {
            storage::private_dir(&home.join("host").join(directory)).unwrap();
            let entry = uuid::Uuid::new_v4().to_string();
            assert!(!entry_is_owned(home, &entry).unwrap());
            storage::write(
                &home.join("host").join(directory).join("fixture.json"),
                &serde_json::json!({"entryId":entry,"state":"acceptedPending"}),
            )
            .unwrap();
            assert!(entry_is_owned(home, &entry).unwrap());
        }
        let import = home
            .join("host/imports")
            .join(uuid::Uuid::new_v4().to_string());
        storage::private_dir(&import).unwrap();
        let entry = uuid::Uuid::new_v4().to_string();
        storage::write(
            &import.join("record.json"),
            &serde_json::json!({"vaultReceipts":[{"entryId":entry,"state":"completed"}]}),
        )
        .unwrap();
        assert!(entry_is_owned(home, &entry).unwrap());
        let remote = uuid::Uuid::new_v4().to_string();
        storage::write(
            &home.join("host/remote-state.json"),
            &serde_json::json!({"entryId":remote}),
        )
        .unwrap();
        assert!(entry_is_owned(home, &remote).unwrap());
        assert!(!entry_is_owned(home, &uuid::Uuid::new_v4().to_string()).unwrap());
    }

    #[test]
    #[ignore = "internal subprocess entry"]
    fn helper_entry() {
        let Ok(channel) = std::env::var("AREAL_TEST_CREDENTIAL_CHANNEL") else {
            return;
        };
        run(
            channel.parse().unwrap(),
            std::env::var("AREAL_TEST_CREDENTIAL_OWNER")
                .unwrap()
                .parse()
                .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn unsuccessful_exit_after_reply_keeps_write_outcome_unknown() {
        for (is_write, code) in [(false, "storageLocked"), (true, "outcomeUnknown")] {
            let status = std::process::ExitStatus::from_raw(2 << 8);
            let err = finish_helper(
                Ok(Some(credential_reply(Ok(None)))),
                Ok((status, false)),
                "decode",
                is_write,
                None,
            )
            .unwrap_err();
            assert_eq!(err.downcast_ref::<crate::wire::Error>().unwrap().code, code);
            assert!(err.to_string().contains("exit=Some(2)"));
        }
    }

    #[test]
    fn unverifiable_exit_keeps_write_outcome_unknown_for_every_channel_result() {
        for (is_write, code) in [(false, "storageLocked"), (true, "outcomeUnknown")] {
            for response in [
                Ok(Some(credential_reply(Ok(None)))),
                Ok(None),
                Err(anyhow::anyhow!("channel detail")),
            ] {
                let err = finish_helper(
                    response,
                    Err(anyhow::anyhow!("private detail")),
                    "read-header",
                    is_write,
                    None,
                )
                .unwrap_err();
                assert_eq!(err.downcast_ref::<crate::wire::Error>().unwrap().code, code);
                assert!(!err.to_string().contains("detail"));
            }
        }
    }

    #[test]
    fn channel_diagnostics_never_copy_error_details_or_misattribute_forced_kill() {
        let cause = std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "secret-payload").into();
        let killed = std::process::ExitStatus::from_raw(libc::SIGKILL);
        let detail = channel_failure("read-header", &cause, killed, true);
        assert!(detail.contains("category=UnexpectedEof"));
        assert!(detail.contains("preKill=unobserved forced=true"));
        assert!(detail.contains("signal=Some(9)"));
        assert!(!detail.contains("secret-payload"));
        let exited = std::process::ExitStatus::from_raw(2 << 8);
        assert!(channel_failure("read-body", &cause, exited, false).contains("exit=Some(2)"));
    }

    #[test]
    fn unverified_writer_blocks_only_its_own_entry_until_exit() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let fixture = Fixture::new();
        let (child, mut channel) = spawn(Some(&fixture.owner)).unwrap();
        let authority = fixture.authority;
        send(
            &mut channel,
            &Invocation {
                authority: authority.clone(),
                request: Request::Hold,
            },
        )
        .unwrap();
        let _: Reply = receive(&mut channel).unwrap();
        authority
            .unreaped_writers
            .lock()
            .unwrap()
            .insert("pending".into(), child);
        assert!(authority.writer_exited("other"));
        assert!(!authority.clone().writer_exited("pending"));
        send(&mut channel, &Value::Null).unwrap();
        let _: Reply = receive(&mut channel).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !authority.writer_exited("pending") {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        assert!(authority.unreaped_writers.lock().unwrap().is_empty());
    }

    #[test]
    fn helper_retains_inherited_owner_until_io_ends() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let Fixture {
            root,
            owner,
            authority,
        } = Fixture::new();
        let path = root.path().join("host.lock");
        let (mut child, mut channel) = spawn(Some(&owner)).unwrap();
        send(
            &mut channel,
            &Invocation {
                authority,
                request: Request::Hold,
            },
        )
        .unwrap();
        let _: Reply = receive(&mut channel).unwrap();
        drop(owner);
        let contender = areal_local_service::storage::open_private(&path, false).unwrap();
        let blocked = contender.try_lock_exclusive().is_err();
        send(&mut channel, &Value::Null).unwrap();
        let _: Reply = receive(&mut channel).unwrap();
        assert!(child.wait().unwrap().success());
        assert!(blocked, "helper lost the original Host lock");
        // 并行测试 fork 时可能短暂继承此 CLOEXEC fd；以内核锁状态确认释放。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match contender.try_lock_exclusive() {
                Ok(()) => break,
                Err(cause) if cause.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "helper retained the Host lock"
                    );
                    std::thread::yield_now();
                }
                Err(cause) => panic!("owner lock probe failed: {cause}"),
            }
        }
    }

    #[test]
    fn execute_with_options_timeout_kills_and_reaps_helper_releasing_lock() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let Fixture {
            root,
            owner,
            authority,
        } = Fixture::new();
        let path = root.path().join("host.lock");
        let err = execute_with_options(
            Some(&owner),
            Some(&authority),
            Request::Hang,
            Duration::from_millis(250),
            None,
        )
        .unwrap_err();
        assert_eq!(
            err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "storageTimeout"
        );
        drop(owner);
        let message = &err.downcast_ref::<crate::wire::Error>().unwrap().message;
        assert!(message.contains("category=timeout"));
        assert!(message.contains("forced=true"));
        // helper 已在返回前完成 kill + wait 回收，继任者必须能拿到 host.lock。
        let contender = areal_local_service::storage::open_private(&path, false).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match contender.try_lock_exclusive() {
                Ok(()) => break,
                Err(cause) if cause.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "timed-out helper retained host.lock"
                    );
                    std::thread::yield_now();
                }
                Err(cause) => panic!("lock probe failed: {cause}"),
            }
        }
    }

    #[test]
    fn execute_with_options_cancel_signal_kills_and_reaps_helper_promptly() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let Fixture {
            root,
            owner,
            authority,
        } = Fixture::new();
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            trigger.store(true, Ordering::Release);
        });
        let started = Instant::now();
        let err = execute_with_options(
            Some(&owner),
            Some(&authority),
            Request::Hang,
            Duration::from_secs(10),
            Some(&cancel),
        )
        .unwrap_err();
        handle.join().unwrap();
        assert_eq!(
            err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "storageTimeout"
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "cancel should reap helper promptly instead of waiting full timeout"
        );
        let _ = root;
    }

    #[test]
    fn execute_with_options_reaps_helper_that_hangs_after_replying() {
        #[cfg(target_os = "macos")]
        if run_signed() {
            return;
        }
        let Fixture {
            root,
            owner,
            authority,
        } = Fixture::new();
        let path = root.path().join("host.lock");
        let started = Instant::now();
        let err = execute_with_options(
            Some(&owner),
            Some(&authority),
            Request::ReplyThenHang,
            Duration::from_millis(250),
            None,
        )
        .unwrap_err();
        assert_eq!(
            err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "storageTimeout"
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "post-reply hang must be terminated under the same deadline"
        );
        drop(owner);
        let contender = areal_local_service::storage::open_private(&path, false).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match contender.try_lock_exclusive() {
                Ok(()) => break,
                Err(cause) if cause.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "post-reply hung helper retained host.lock"
                    );
                    std::thread::yield_now();
                }
                Err(cause) => panic!("lock probe failed: {cause}"),
            }
        }
    }

    #[test]
    fn entry_is_owned_ignores_unrelated_corrupt_vault_operation() {
        let fixture = Fixture::new();
        let home = fixture.root.path();
        storage::private_dir(&home.join("host/vault-operations")).unwrap();
        std::fs::write(home.join("host/vault-operations/000-corrupt.json"), b"{bad").unwrap();
        let entry = uuid::Uuid::new_v4().to_string();
        storage::write(
            &home.join("host/vault-operations/zzz-valid.json"),
            &serde_json::json!({"entryId": entry, "state": "acceptedPending"}),
        )
        .unwrap();
        assert!(entry_is_owned(home, &entry).unwrap());
    }
}

#[cfg(test)]
#[test]
fn keychain_identity_rejection_requires_authorization_not_unlocking() {
    let error = reply_value(Reply {
        status: -25293,
        value: None,
        diagnostic: None,
    })
    .unwrap_err();
    assert_eq!(
        error.downcast_ref::<crate::wire::Error>().unwrap().code,
        "storageAuthorizationRequired"
    );
}

#[test]
fn credential_read_error_is_not_reported_as_absent() {
    let fixture = tempfile::tempdir().unwrap();
    let path = sealed_path(fixture.path(), "synthetic");
    std::fs::create_dir_all(&path).unwrap();
    let cause = reply_value(credential_reply(read_sealed(
        fixture.path(),
        "synthetic",
        "synthetic",
    )))
    .unwrap_err();
    assert_eq!(
        cause.downcast_ref::<crate::wire::Error>().unwrap().code,
        "storageLocked"
    );
    assert!(
        !cause
            .to_string()
            .contains(&fixture.path().display().to_string())
    );
    assert!(reply_value(credential_reply(Ok(None))).unwrap().is_none());
    let cause = reply_value(credential_reply(Err(error(
        "storageLocked",
        "credential envelope failed authentication",
    ))))
    .unwrap_err();
    assert!(
        cause
            .to_string()
            .ends_with("credential envelope failed authentication")
    );
}

#[test]
fn sealed_credentials_round_trip_and_bind_to_the_master_key() {
    let key = [7u8; MASTER_KEY_BYTES];
    let plaintext = br#"{"token":"secret-value"}"#.to_vec();
    let sealed = seal(&key, &plaintext).unwrap();
    // 密文不能含明文片段，且同一明文两次封装得到不同 nonce。
    assert!(!sealed.windows(6).any(|window| window == b"secret"));
    assert_ne!(sealed, seal(&key, &plaintext).unwrap());
    assert_eq!(unseal(&key, &sealed).unwrap(), plaintext);
    // 换一把主密钥必须认证失败，而不是返回错误明文。
    let mut other = key;
    other[0] ^= 0xff;
    let failure = unseal(&other, &sealed).unwrap_err();
    assert!(failure.is::<EnvelopeInvalid>());
    let failure = reply_value(credential_reply(Err(failure))).unwrap_err();
    assert!(failure.is::<EnvelopeInvalid>());
    assert_eq!(
        failure.downcast_ref::<crate::wire::Error>().unwrap().code,
        "envelopeCorrupted"
    );
    let mobile = crate::remote_state::remote_credential_error(failure);
    assert_eq!(
        mobile.downcast_ref::<crate::wire::Error>().unwrap().code,
        "remoteCredentialUnreadable"
    );
    // 篡改任一字节都必须被拒绝。
    let mut tampered = sealed.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    assert!(unseal(&key, &tampered).is_err());
    assert!(unseal(&key, &sealed[..SEAL_NONCE_BYTES + 1]).is_err());
}

#[test]
fn sealed_credential_files_are_private_and_home_scoped() {
    let root = tempfile::tempdir().unwrap();
    let home = storage::prepare_host_home(root.path()).unwrap();
    storage::private_dir(&home.join("host")).unwrap();
    let service = master_key_service(&home);
    // 服务名只由 Home 决定：换包、换可执行路径都不会改变条目名。
    assert_eq!(service, master_key_service(&home));
    assert!(service.starts_with("org.areal.credential.v1."));
    let path = sealed_path(&home, "entry-id");
    assert_eq!(path, home.join("host/vault-sealed/entry-id.bin"));
}

#[cfg(test)]
#[test]
fn existing_envelopes_prevent_replacement_master_key() {
    let root = tempfile::tempdir().unwrap();
    assert!(!sealed_credentials_exist(root.path()).unwrap());
    storage::private_dir(&root.path().join("host/vault-sealed")).unwrap();
    storage::write_bytes(&sealed_path(root.path(), "fixture"), b"encrypted").unwrap();
    assert!(sealed_credentials_exist(root.path()).unwrap());
}

#[cfg(test)]
#[test]
fn executable_mismatch_replies_over_channel_instead_of_exiting_empty() {
    let root = tempfile::tempdir().unwrap();
    let owner = storage::open_private(&root.path().join("host.lock"), true).unwrap();
    let (mut parent, mut child) = UnixStream::pair().unwrap();
    send(
        &mut parent,
        &Invocation {
            authority: Authority {
                unreaped_writers: Default::default(),
                executable: None,
                build: None,
                host_id: "host".into(),
                generation: "gen".into(),
                token: "tok".into(),
            },
            request: Request::Read {
                entry: "entry".into(),
                interaction_allowed: false,
            },
        },
    )
    .unwrap();
    run_with_authenticator(&mut child, &owner, |_, _, _| {
        Err(error(
            "credentialHostRestartRequired",
            "Host executable was replaced on disk; restart the background Host",
        ))
    })
    .unwrap();
    let reply: Reply = receive(&mut parent).unwrap();
    assert_eq!(reply.status, EXECUTABLE_MISMATCH);
    let err = reply_value(reply).unwrap_err();
    assert_eq!(
        err.downcast_ref::<crate::wire::Error>().unwrap().code,
        "credentialHostRestartRequired"
    );
}

#[cfg(test)]
#[test]
fn storage_missing_survives_helper_reply_without_downgrading_to_locked() {
    let failure = reply_value(credential_reply(Err(error(
        "storageMissing",
        "credential master key is missing",
    ))))
    .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<crate::wire::Error>().unwrap().code,
        "storageMissing"
    );
}

#[cfg(test)]
#[test]
fn parse_batch_reply_isolates_corrupted_entries_from_healthy_ones() {
    let good = credential_reply(Ok(Some(serde_json::json!("sk-good"))));
    let corrupt = credential_reply(Err(anyhow::Error::new(EnvelopeInvalid(
        "credential envelope failed authentication",
    ))));
    let missing = credential_reply(Err(error(
        "storageMissing",
        "credential master key is missing",
    )));
    let payload = serde_json::json!({
        "entry-good": good,
        "entry-corrupt": corrupt,
        "entry-missing": missing,
    });
    let parsed = parse_batch_reply(Some(payload)).unwrap();
    assert_eq!(
        parsed["entry-good"].as_ref().unwrap().as_ref(),
        Some(&serde_json::json!("sk-good"))
    );
    assert_eq!(
        parsed["entry-corrupt"]
            .as_ref()
            .unwrap_err()
            .downcast_ref::<crate::wire::Error>()
            .unwrap()
            .code,
        "envelopeCorrupted"
    );
    assert_eq!(
        parsed["entry-missing"]
            .as_ref()
            .unwrap_err()
            .downcast_ref::<crate::wire::Error>()
            .unwrap()
            .code,
        "storageMissing"
    );
}

#[cfg(test)]
#[test]
fn read_batch_retains_healthy_entries_around_a_file_error() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let key = [7; MASTER_KEY_BYTES];
    let ids: [String; 4] = std::array::from_fn(|_| uuid::Uuid::new_v4().to_string());
    let [one, unreadable, unowned, two] = &ids;
    let slots = home.join("host/vault-slots");
    storage::private_dir(&slots).unwrap();
    for id in [one, unreadable, two] {
        storage::write(
            &slots.join(format!("{id}.json")),
            &serde_json::json!({"entryId":id}),
        )
        .unwrap();
    }
    storage::private_dir(&sealed_path(home, unreadable)).unwrap();
    for id in [one, unowned, two] {
        storage::write_bytes(
            &sealed_path(home, id),
            &seal(&key, &serde_json::to_vec(id).unwrap()).unwrap(),
        )
        .unwrap();
    }
    let raw = read_batch_with_key(home, "fixture", &ids, true, || Ok(key)).unwrap();
    let batch = parse_batch_reply(Some(raw)).unwrap();
    assert!(batch[unowned].is_err());
    for id in [one, two] {
        assert_eq!(batch[id].as_ref().unwrap().as_ref().unwrap(), id);
    }
    assert_eq!(
        batch[unreadable]
            .as_ref()
            .unwrap_err()
            .downcast_ref::<crate::wire::Error>()
            .unwrap()
            .code,
        "storageLocked"
    );
}
