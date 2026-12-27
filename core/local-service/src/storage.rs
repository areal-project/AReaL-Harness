//! 登记只提供发现线索；活性必须经控制连接和 Core 认证共同确认。
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn canonical_pending(path: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    if path.exists() {
        return Ok(path.canonicalize()?);
    }
    // 悬空链接不能被当作可创建的新目录。
    ensure!(std::fs::symlink_metadata(&path).is_err(), "dangling path");
    Ok(
        canonical_pending(path.parent().context("path has no parent")?)?
            .join(path.file_name().context("path has no name")?),
    )
}

pub fn prepare_host_home(path: &Path) -> Result<PathBuf> {
    if let Err(error) = std::fs::symlink_metadata(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(error.into());
        }
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
    }
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let meta = directory.metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() },
        "Host home must be owned by the current user"
    );
    let mode = meta.permissions().mode() & 0o7777;
    // 同 UID 且不含全局可写位（o+w）或特殊权限位（setuid/setgid/sticky）的目录，
    // 例如常见 umask 002 产生的 0775 或 0755/0750，安全收窄至 0700；仍拒绝他用户或 o+w 目录。
    if mode & 0o7002 == 0 && mode & 0o077 != 0 {
        directory.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        // 仅输出权限位变化，绝不将用户自定义 Host home 路径写入 stderr。
        eprintln!("Restricted Host home permissions ({mode:04o}) to 0700");
    } else {
        ensure!(
            mode & 0o7077 == 0,
            "Host home must be private (mode 0700) without world-writable or special bits"
        );
    }
    let after = directory.metadata()?;
    let named = std::fs::symlink_metadata(path)?;
    ensure!(
        named.is_dir()
            && after.uid() == unsafe { libc::geteuid() }
            && after.mode() & 0o7077 == 0
            && after.dev() == named.dev()
            && after.ino() == named.ino(),
        "Host home changed during initialization"
    );
    Ok(path.canonicalize()?)
}

pub fn private_dir(path: &Path) -> Result<()> {
    if !path.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
    }
    check_private_dir(path)
}

pub fn check_private_dir(path: &Path) -> Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir()
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.permissions().mode() & 0o077 == 0,
        "service directory must be owned by the current user with mode 700: {}",
        path.display()
    );
    Ok(())
}

pub fn open_private(path: &Path, create: bool) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)?;
    validate(&file)?;
    Ok(file)
}

/// 校验私有日志文件为当前用户普通文件、无 `o+w`/特殊权限位，并将历史 `0644`/`0640` 收窄为 `0600`。
fn validate_and_tighten_private_log(file: &File) -> Result<()> {
    let meta = file.metadata()?;
    let mode = meta.permissions().mode() & 0o7777;
    ensure!(
        meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && (mode & 0o7002) == 0,
        "rotating log must be a regular user-owned file without world-write or special bits"
    );
    if (mode & 0o077) != 0 {
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    validate(file)
}

/// 检查并以追加模式打开 0600 私有日志文件；超过 `max_bytes` 时按 `.1`..`.backups` 轮转，
/// 避免重启截断覆盖现场日志，同时限制磁盘占用并拒绝符号链接。
pub fn open_rotating_log(path: &Path, max_bytes: u64, backups: usize) -> Result<File> {
    rotate_log_if_needed(path, max_bytes, backups)?;
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    validate_and_tighten_private_log(&file)?;
    Ok(file)
}

/// 校验私有日志文件不是符号链接且满足权限约束；若当前体积 >= `max_bytes` 则在收窄权限后按 `.1`..`.backups` 轮转。
/// 返回 `Ok(true)` 表示执行了轮转，`Ok(false)` 表示未达到轮转阈值或文件尚不存在。
pub fn rotate_log_if_needed(path: &Path, max_bytes: u64, backups: usize) -> Result<bool> {
    if let Some(parent) = path.parent() {
        private_dir(parent)?;
    }
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    ensure!(
        meta.file_type().is_file(),
        "rotating log target is not a regular file"
    );
    // 必须在比较阈值与改名到 `.1` 之前校验并收窄权限，避免 `0666`/`0644` 大文件绕过权限门禁。
    let existing = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)?;
    validate_and_tighten_private_log(&existing)?;
    let existing_len = existing.metadata()?.len();
    drop(existing);
    if existing_len < max_bytes || backups == 0 {
        return Ok(false);
    }
    let rotated_path = |idx: usize| -> PathBuf {
        let mut name = path.as_os_str().to_os_string();
        name.push(format!(".{idx}"));
        PathBuf::from(name)
    };
    let oldest = rotated_path(backups);
    if std::fs::symlink_metadata(&oldest).is_ok_and(|m| m.file_type().is_file()) {
        let _ = std::fs::remove_file(&oldest);
    }
    for idx in (1..backups).rev() {
        let src = rotated_path(idx);
        let dst = rotated_path(idx + 1);
        if std::fs::symlink_metadata(&src).is_ok_and(|m| m.file_type().is_file()) {
            let _ = std::fs::rename(&src, &dst);
        }
    }
    std::fs::rename(path, rotated_path(1))?;
    Ok(true)
}

/// 当当前进程的 stderr（以及可选 stdout）正指向该日志文件且达到 `max_bytes` 时，
/// 原子轮转并用 `dup2` 将已打开的文件描述符切到新的 0600 文件，确保长期常驻进程日志有界。
pub fn rotate_attached_stdio_log(path: &Path, max_bytes: u64, backups: usize) -> Result<bool> {
    use std::os::unix::io::AsRawFd;
    let target_meta = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => meta,
        Ok(_) => anyhow::bail!("rotating log target is not a regular file"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    if target_meta.len() < max_bytes {
        return Ok(false);
    }
    let fd_matches = |fd: libc::c_int| -> bool {
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
            return false;
        }
        let st = unsafe { stat.assume_init() };
        #[allow(clippy::unnecessary_cast)]
        {
            st.st_dev as u64 == target_meta.dev() && st.st_ino as u64 == target_meta.ino()
        }
    };
    let stderr_attached = fd_matches(libc::STDERR_FILENO);
    let stdout_attached = fd_matches(libc::STDOUT_FILENO);
    if !stderr_attached && !stdout_attached {
        return Ok(false);
    }
    let fresh = open_rotating_log(path, max_bytes, backups)?;
    let raw = fresh.as_raw_fd();
    if stderr_attached {
        let _ = unsafe { libc::dup2(raw, libc::STDERR_FILENO) };
    }
    if stdout_attached {
        let _ = unsafe { libc::dup2(raw, libc::STDOUT_FILENO) };
    }
    Ok(true)
}

fn validate(file: &File) -> Result<()> {
    let m = file.metadata()?;
    ensure!(
        m.is_file() && m.uid() == unsafe { libc::geteuid() } && m.permissions().mode() & 0o077 == 0,
        "service file must be a regular file owned by the current user with mode 600"
    );
    Ok(())
}

const MAX_SERVICE_FILE_BYTES: u64 = 256 * 1024;

pub fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    // 必须使用 O_NONBLOCK | O_NOFOLLOW 打开：若目录内存在无写端的 FIFO，绝不在 open() 阶段永久阻塞主线程，
    // 紧接着由 validate() 拒绝非普通文件。
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)?;
    read_private_json(&file)
}

/// 允许用已核验父目录的 openat 句柄复用相同的权限和大小限制。
pub fn read_private_json<T: DeserializeOwned>(file: &File) -> Result<T> {
    validate(file)?;
    let len = file.metadata()?.len();
    ensure!(
        len <= MAX_SERVICE_FILE_BYTES,
        "service file exceeds 256 KiB"
    );
    // 整块读入有界缓冲再解析，避免 serde_json::from_reader 对裸 File 逐字节 read()。
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(MAX_SERVICE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_SERVICE_FILE_BYTES,
        "service file exceeds 256 KiB"
    );
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn write(path: &Path, value: &impl Serialize) -> Result<()> {
    let _ = write_returning_metadata(path, value)?;
    Ok(())
}

/// 原子写盘并返回落盘文件句柄的元数据，供调用方把缓存印记绑定到实际写入的 inode。
pub fn write_returning_metadata(
    path: &Path,
    value: &impl Serialize,
) -> Result<Option<std::fs::Metadata>> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    write_bytes_returning_metadata(path, &bytes)
}

/// 同目录临时文件 + fsync + 改名 + fsync 目录；临时文件名以 `.tmp` 开头，见 `json_records`。
pub fn write_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    let _ = write_bytes_returning_metadata(path, bytes)?;
    Ok(())
}

/// 同目录临时文件 + fsync + 改名 + fsync 目录；返回改名后同一文件句柄的元数据。
/// 若改名与目录同步均已成功，仅元数据读取失败时返回 Ok(None)，不把已落盘的写入转成失败。
pub fn write_bytes_returning_metadata(
    path: &Path,
    bytes: &[u8],
) -> Result<Option<std::fs::Metadata>> {
    let parent = path.parent().context("missing parent")?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    let persisted = file.persist(path)?;
    File::open(parent)?.sync_all()?;
    Ok(persisted.metadata().ok())
}

/// 读当前用户拥有的普通文件，不限大小、不要求 0600；不存在返回 None。
pub fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.uid() == unsafe { libc::geteuid() },
        "source must be a regular file owned by current user"
    );
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes)?;
    Ok(Some(bytes))
}

/// `read_bytes` 再按 JSON 解析。
pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    read_bytes(path)?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into))
        .transpose()
}

/// 列出目录里的 `*.json` 记录。`write` 崩溃时留下的 `.tmp*` 临时文件不是记录，
/// `clean` 为真时顺手删掉；只在持有目录写权的启动阶段传真。
pub fn json_records(directory: &Path, clean: bool) -> Result<Vec<PathBuf>> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut records = Vec::new();
    for entry in entries {
        let path = entry?.path();
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        if name.starts_with(".tmp") {
            if clean {
                // 仅清理本模块写出的普通临时文件；目录或不可删杂项不阻断目录扫描与 Host 启动。
                if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
                    let _ = std::fs::remove_file(&path);
                }
            }
        } else if path
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            records.push(path);
        }
    }
    records.sort();
    Ok(records)
}

/// 已结算回执的保留期：重试同一 requestId 在这段时间内仍得到原回执。
pub const SETTLED_RECEIPT_RETENTION: std::time::Duration =
    std::time::Duration::from_secs(24 * 60 * 60);

/// 文件最后一次写入早于保留期。回执每次改状态都整份重写，所以 mtime 就是结算时间。
pub fn past_retention(path: &Path) -> Result<bool> {
    let modified = std::fs::symlink_metadata(path)?.modified()?;
    Ok(modified
        .elapsed()
        .is_ok_and(|age| age >= SETTLED_RECEIPT_RETENTION))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopReceipt {
    pub operation: areal_protocol::service::StopOperation,
    pub service: areal_protocol::service::Service,
    pub cleanup_confirmed: bool,
}

pub fn stop_receipt_path(directory: &Path, request_id: &str) -> Result<PathBuf> {
    ensure!(
        !request_id.is_empty() && request_id.len() <= 256,
        "request ID must contain 1 to 256 bytes"
    );
    Ok(directory
        .join("operations")
        .join(format!("{}.json", digest(request_id.as_bytes()))))
}

pub fn read_stop_receipt(directory: &Path, request_id: &str) -> Result<Option<StopReceipt>> {
    let path = stop_receipt_path(directory, request_id)?;
    if path.parent().unwrap().exists() {
        private_dir(path.parent().unwrap())?;
    }
    match read::<StopReceipt>(&path) {
        Ok(receipt) => {
            ensure!(
                receipt.operation.request_id == request_id,
                "invalid operation receipt"
            );
            Ok(Some(receipt))
        }
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub fn write_stop_receipt(directory: &Path, receipt: &StopReceipt) -> Result<()> {
    let path = stop_receipt_path(directory, &receipt.operation.request_id)?;
    private_dir(path.parent().unwrap())?;
    File::open(directory)?.sync_all()?;
    write(&path, receipt)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrashReceipt {
    pub version: u32,
    pub unexpected_core_exit: bool,
    pub identity: areal_protocol::service::Identity,
    pub owner: Option<areal_protocol::service::Owner>,
    pub components: std::collections::BTreeMap<String, String>,
    pub cleanup_confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CleanupReceipt {
    pub version: u32,
    pub identity: areal_protocol::service::Identity,
    pub owner: Option<areal_protocol::service::Owner>,
    pub components: std::collections::BTreeMap<String, String>,
    pub cleanup_confirmed: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherCleanup {
    pub identity: areal_protocol::service::Identity,
    pub unexpected_core_exit: bool,
    pub runtime_cleanup_confirmed: bool,
}

/// 启动尚未发布 service.json 时的有界清理证明。
///
/// 该证明只由 launcher 在 startup 阶段观察到两个受管子进程退出、并由
/// Runtime 的专用清理 FD 确认后写入。Host 仍须核对 requestId、代际、owner、
/// serviceId、组件和锁指纹，缺任一绑定都不能把 admissionUnknown 放行。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherStartupCleanup {
    pub request_id: String,
    pub identity: areal_protocol::service::Identity,
    pub child_exit_confirmed: bool,
    pub runtime_cleanup_confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartupCleanup {
    pub version: u32,
    pub request_id: String,
    pub identity: areal_protocol::service::Identity,
    pub owner: Option<areal_protocol::service::Owner>,
    pub components: std::collections::BTreeMap<String, String>,
    pub child_exit_confirmed: bool,
    pub cleanup_confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReplacementPublication {
    Unconfirmed,
    Published(areal_protocol::service::Identity),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplacementReceipt {
    pub original: areal_protocol::service::Identity,
    pub owner: Option<areal_protocol::service::Owner>,
    pub components: std::collections::BTreeMap<String, String>,
    pub successor: ReplacementPublication,
}

pub fn read_optional<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match read(path) {
        Ok(value) => Ok(Some(value)),
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdmittedStopCheck {
    Found,
    NotFound,
    Unknown(String),
}

/// 核对服务目录是否存在原代际的已受理停止回执：
/// 任一停止回执文件损坏或不可读时绝不返回 `NotFound`，必须返回 `Unknown` 阻断自动换代重启。
pub fn check_admitted_stop_receipt(
    directory: &Path,
    identity: &areal_protocol::service::Identity,
) -> AdmittedStopCheck {
    let operations = directory.join("operations");
    if !operations.exists() {
        return AdmittedStopCheck::NotFound;
    }
    if let Err(error) = private_dir(&operations) {
        return AdmittedStopCheck::Unknown(format!("operations directory invalid: {error}"));
    }
    let records = match json_records(&operations, false) {
        Ok(records) => records,
        Err(error) => {
            return AdmittedStopCheck::Unknown(format!("operations directory unreadable: {error}"));
        }
    };
    let mut first_unknown: Option<String> = None;
    for path in records {
        let receipt: StopReceipt = match read(&path) {
            Ok(receipt) => receipt,
            Err(error) => {
                first_unknown.get_or_insert_with(|| {
                    format!("unreadable stop receipt {}: {error}", path.display())
                });
                continue;
            }
        };
        // 先校验回执内部身份一致性，防止仅 operation.generation 损坏但 service.identity 仍指向当前服务的回执
        // 被误判为“其他代际”而跳过并放行恢复。
        if receipt.operation.version != areal_protocol::service::VERSION
            || receipt.operation.request_id.is_empty()
            || receipt.operation.service_id != receipt.service.identity.service_id
            || receipt.operation.generation != receipt.service.identity.generation
        {
            first_unknown.get_or_insert_with(|| {
                format!("inconsistent stop receipt identity {}", path.display())
            });
            continue;
        }
        if receipt.operation.generation != identity.generation {
            continue;
        }
        if receipt.service.identity != *identity {
            first_unknown.get_or_insert_with(|| {
                format!(
                    "invalid original-generation stop receipt {}",
                    path.display()
                )
            });
            continue;
        }
        if receipt.operation.state != areal_protocol::service::StopOperationState::Blocked {
            return AdmittedStopCheck::Found;
        }
    }
    match first_unknown {
        Some(reason) => AdmittedStopCheck::Unknown(reason),
        None => AdmittedStopCheck::NotFound,
    }
}

pub fn has_admitted_stop_receipt(
    directory: &Path,
    identity: &areal_protocol::service::Identity,
) -> Result<bool> {
    match check_admitted_stop_receipt(directory, identity) {
        AdmittedStopCheck::Found => Ok(true),
        AdmittedStopCheck::NotFound => Ok(false),
        AdmittedStopCheck::Unknown(reason) => anyhow::bail!("stopReceiptUnreadable: {reason}"),
    }
}

/// 将损坏的非回执配置文件原子归档为同目录 `*.corrupt.<ms>.bak`（0600），供显式修复路径保留原始字节。
/// 严禁对 journal、stop 回执或操作回执调用此函数。
pub fn quarantine_corrupt_config(path: &Path) -> Result<Option<PathBuf>> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
        Ok(meta) => {
            ensure!(
                meta.is_file() && meta.uid() == unsafe { libc::geteuid() },
                "refusing to quarantine non-owned or non-regular config file"
            );
        }
    }
    let parent = path.parent().context("config path has no parent")?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("config path has no valid file name")?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let backup = parent.join(format!("{name}.corrupt.{stamp}.bak"));
    std::fs::rename(path, &backup)?;
    let _ = std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o600));
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(Some(backup))
}

pub fn validate_service_directory(
    service: &areal_protocol::service::Service,
    id: &str,
) -> Result<()> {
    let data = &service.identity.data_dir;
    ensure!(
        service.identity.service_id == id
            && uuid::Uuid::parse_str(&service.identity.generation).is_ok()
            && service.identity.protocol_version == areal_protocol::service::VERSION,
        "invalid service record for {id}"
    );
    ensure!(
        data.is_dir()
            && data.canonicalize()? == *data
            && &digest(data.as_os_str().as_encoded_bytes())[..24] == id,
        "service data directory differs from registry for {id}: {}",
        data.display()
    );
    if let Some(bound) = read_optional::<PathBuf>(&data.join("service-workspace"))? {
        ensure!(
            service.identity.workspace == bound,
            "service workspace differs from Store binding for {id}"
        );
        for name in ["service.lock", "owner.lock"] {
            let path = data.join(name);
            ensure!(
                path.try_exists()?,
                "missing lifecycle lock for bound Store: {}",
                path.display()
            );
        }
    }
    Ok(())
}

/// fork 到 exec 之间子进程仍可能持有刚释放的锁描述符。只等短暂交接，
/// 不解锁其他所有者；成功后调用方仍须核对命名锁身份。
pub fn try_lock_exclusive_handoff(file: &File) -> std::io::Result<()> {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_millis(100);
    loop {
        match file.try_lock_exclusive() {
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(error);
                }
                std::thread::sleep(remaining.min(Duration::from_millis(2)));
            }
            result => return result,
        }
    }
}

pub fn check_lock_identity(file: &File, path: &Path) -> Result<()> {
    let held = file.metadata()?;
    let named = std::fs::symlink_metadata(path)?;
    ensure!(
        named.is_file()
            && named.nlink() == 1
            && held.dev() == named.dev()
            && held.ino() == named.ino(),
        "lifecycle lock was replaced: {}",
        path.display()
    );
    Ok(())
}

pub fn available(path: &Path) -> Result<bool> {
    // 这里只观察独占 owner；真正启动或打开数据仍须取得独占锁。
    let file = open_private(path, true)?;
    match FileExt::try_lock_shared(&file) {
        Ok(()) => {
            check_lock_identity(&file, path)?;
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(e.into()),
    }
}

#[derive(PartialEq, Eq)]
pub enum ProjectLocks {
    Free,
    ServiceOwned,
    StoreOwned,
}

pub fn project_locks(data: &Path) -> Result<ProjectLocks> {
    for (name, owned) in [
        ("service.lock", ProjectLocks::ServiceOwned),
        ("owner.lock", ProjectLocks::StoreOwned),
    ] {
        let path = data.join(name);
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) => file,
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => continue,
            Err(cause) => return Err(cause).with_context(|| format!("inspect {}", path.display())),
        };
        let meta = file.metadata()?;
        ensure!(
            meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
            "untrusted lifecycle lock {}",
            path.display()
        );
        check_lock_identity(&file, &path)?;
        match FileExt::try_lock_shared(&file) {
            Ok(()) => check_lock_identity(&file, &path)?,
            Err(cause) if cause.kind() == std::io::ErrorKind::WouldBlock => return Ok(owned),
            Err(cause) => return Err(cause.into()),
        }
    }
    Ok(ProjectLocks::Free)
}

pub fn store_available(data: &Path) -> Result<bool> {
    let file = store_lock(data)?;
    let path = data.join("owner.lock");
    check_lock_identity(&file, &path)?;
    match FileExt::try_lock_shared(&file) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn store_lock(data: &Path) -> Result<File> {
    open_store_lock(data, true)
}

pub(crate) fn open_store_lock(data: &Path, create: bool) -> Result<File> {
    // 旧版 owner.lock 可能为 0644；它不包含身份或凭据，保留原有权限。
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(data.join("owner.lock"))?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
        "invalid Core owner lock"
    );
    Ok(file)
}

pub fn bind_workspace(data: &Path, workspace: &Path) -> Result<()> {
    let owner = store_lock(data)?;
    owner
        .try_lock_exclusive()
        .context("stop the Core before binding its data")?;
    check_lock_identity(&owner, &data.join("owner.lock"))?;
    let binding = data.join("service-workspace");
    if binding.exists() {
        ensure!(
            read::<PathBuf>(&binding)? == workspace,
            "data directory is bound to another workspace"
        );
        return Ok(());
    }
    // 首次绑定须在 Core 停止时检查历史；元数据不使用 Store 的 .json 后缀。
    for entry in std::fs::read_dir(data)? {
        let path = entry?.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let record: serde_json::Value = serde_json::from_slice(&std::fs::read(&path)?)?;
        let cwd = record["thread"]["cwd"]
            .as_str()
            .context("stored thread has no cwd")?;
        ensure!(
            Path::new(cwd).canonicalize()?.starts_with(workspace),
            "stored thread belongs to another workspace: {}",
            path.display()
        );
    }
    write(&binding, &workspace)
}

pub fn registry(root: &Path, id: &str) -> Result<PathBuf> {
    ensure!(
        id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid instance ID"
    );
    Ok(root.join("services").join(id))
}

/// 临时名不长于 control.sock，连同结尾 NUL 也能装入 Darwin sun_path。
pub fn private_socket_name(socket: &Path) -> Result<PathBuf> {
    let name = format!(".{:011x}", uuid::Uuid::new_v4().as_u128() & 0xfff_ffff_ffff);
    let path = socket.with_file_name(name);
    ensure!(
        path.as_os_str().as_encoded_bytes().len() < 104,
        "temporary socket path too long"
    );
    Ok(path)
}

pub fn control_socket(directory: &Path) -> Result<PathBuf> {
    let inline = directory.join("control.sock");
    if inline.as_os_str().as_encoded_bytes().len() < 104 {
        return Ok(inline);
    }
    let path = PathBuf::from("/tmp")
        .join(format!("areal-{}", unsafe { libc::geteuid() }))
        .join(format!(
            "{}.sock",
            digest(directory.as_os_str().as_encoded_bytes())
        ));
    ensure!(
        path.as_os_str().as_encoded_bytes().len() < 104,
        "service socket path is too long: {}",
        path.display()
    );
    Ok(path)
}

pub fn file_digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    let mut file = File::open(path)?;
    let mut bytes = [0u8; 65536];
    loop {
        let n = file.read(&mut bytes)?;
        if n == 0 {
            break;
        }
        hash.update(&bytes[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub fn rotation_path(directory: &Path, request_id: &str) -> PathBuf {
    directory.join(format!("rotation-{}.json", digest(request_id.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn both_socket_names_fit_darwin_and_share_parent() {
        for n in [90, 103, 104, 300] {
            let dir = PathBuf::from("/").join("a".repeat(n - 14));
            let socket = control_socket(&dir).unwrap();
            assert_eq!(socket.starts_with("/tmp"), n >= 104);
            if n < 104 {
                assert_eq!(socket.as_os_str().len(), n);
            }
            let temp = private_socket_name(&socket).unwrap();
            assert_eq!(temp.parent(), socket.parent());
            assert!(temp.as_os_str().len() < 104);
        }
    }

    #[test]
    fn availability_observers_share_reads_but_reject_live_owners() {
        let root = tempfile::tempdir().unwrap();
        for name in ["service.lock", "owner.lock"] {
            let path = root.path().join(name);
            let reader = open_private(&path, true).unwrap();
            FileExt::try_lock_shared(&reader).unwrap();
            assert!(available(&path).unwrap());
            if name == "owner.lock" {
                assert!(store_available(root.path()).unwrap());
            }
            let owner = open_private(&path, true).unwrap();
            assert!(owner.try_lock_exclusive().is_err());
            drop(reader);
            owner.try_lock_exclusive().unwrap();
            assert!(!available(&path).unwrap());
            if name == "owner.lock" {
                assert!(!store_available(root.path()).unwrap());
            }
        }
    }

    #[test]
    fn host_home_restricts_legacy_directory_without_changing_children() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("legacy");
        std::fs::create_dir(&home).unwrap();
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o755)).unwrap();
        let child = home.join("child");
        std::fs::create_dir(&child).unwrap();
        std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(home.join("config.toml"), b"original").unwrap();
        prepare_host_home(&home).unwrap();
        assert_eq!(std::fs::metadata(&home).unwrap().mode() & 0o7777, 0o700);
        assert_eq!(std::fs::metadata(&child).unwrap().mode() & 0o7777, 0o755);
        assert_eq!(
            std::fs::read(home.join("config.toml")).unwrap(),
            b"original"
        );
        prepare_host_home(&home).unwrap();
        let alias = root.path().join("alias");
        symlink(&home, &alias).unwrap();
        assert!(prepare_host_home(&alias).is_err());
        // 同 UID 且无 o+w 的 0775 / 0750 自动收窄至 0700；o+w (0777) 与特殊权限位继续拒绝。
        for relaxed in [0o775, 0o750] {
            std::fs::set_permissions(&home, std::fs::Permissions::from_mode(relaxed)).unwrap();
            prepare_host_home(&home).unwrap();
            assert_eq!(std::fs::metadata(&home).unwrap().mode() & 0o7777, 0o700);
        }
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(prepare_host_home(&home).is_err());
        assert_eq!(std::fs::metadata(&home).unwrap().mode() & 0o7777, 0o777);
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn canonical_identity_and_private_records_reject_symlinks() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        private_dir(&target).unwrap();
        let alias = root.path().join("alias");
        symlink(&target, &alias).unwrap();
        assert_eq!(
            canonical_pending(&alias.join("new/state")).unwrap(),
            target.canonicalize().unwrap().join("new/state")
        );
        assert!(private_dir(&alias).is_err());
        write(&target.join("record"), &"value").unwrap();
        symlink(target.join("record"), root.path().join("record")).unwrap();
        assert!(read::<String>(&root.path().join("record")).is_err());
    }

    #[test]
    fn binding_requires_exclusive_store_and_matching_history() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        let other = root.path().join("other");
        let data = root.path().join("state");
        for path in [&workspace, &other, &data] {
            std::fs::create_dir(path).unwrap();
        }
        let workspace = workspace.canonicalize().unwrap();
        let other = other.canonicalize().unwrap();
        let owner = store_lock(&data).unwrap();
        owner.try_lock_exclusive().unwrap();
        assert!(bind_workspace(&data, &workspace).is_err());
        drop(owner);
        let record = data.join("00000000-0000-0000-0000-000000000000.json");
        write(&record, &serde_json::json!({"thread":{"cwd":other}})).unwrap();
        assert!(bind_workspace(&data, &workspace).is_err());
        write(&record, &serde_json::json!({"thread":{"cwd":workspace}})).unwrap();
        bind_workspace(&data, &workspace).unwrap();
        assert!(bind_workspace(&data, &other).is_err());
        assert_eq!(
            std::fs::read_dir(data)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e.path().extension().is_some_and(|e| e == "json"))
                .count(),
            1
        );
    }

    #[test]
    fn corrupt_stop_receipt_returns_unknown_instead_of_false() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("svc");
        private_dir(&dir.join("operations")).unwrap();
        std::fs::write(dir.join("operations/stop-corrupt.json"), b"{not valid json").unwrap();
        let identity = areal_protocol::service::Identity {
            protocol_version: 1,
            service_id: "svc-1".into(),
            generation: "gen-1".into(),
            workspace: root.path().to_path_buf(),
            data_dir: dir.clone(),
            config_fingerprint: "fp".into(),
        };
        assert!(matches!(
            check_admitted_stop_receipt(&dir, &identity),
            AdmittedStopCheck::Unknown(_)
        ));
        let err = has_admitted_stop_receipt(&dir, &identity).unwrap_err();
        assert!(err.to_string().contains("stopReceiptUnreadable"));

        // P1 回归：合法 JSON 停止回执内部代际冲突（service.identity 指向当前服务 gen-1，但 operation.generation
        // 被损坏为 other-gen）绝不能跳过返回 NotFound，必须返回 Unknown。
        std::fs::remove_file(dir.join("operations/stop-corrupt.json")).unwrap();
        let conflicting = StopReceipt {
            operation: areal_protocol::service::StopOperation {
                version: areal_protocol::service::VERSION,
                request_id: "req-conflict-1".into(),
                service_id: identity.service_id.clone(),
                generation: "other-gen".into(),
                cancel: false,
                state: areal_protocol::service::StopOperationState::Completed,
                message: None,
                lifecycle: None,
            },
            service: areal_protocol::service::Service {
                identity: identity.clone(),
                owner: None,
                endpoint: "http://127.0.0.1:1".into(),
                web_url: "http://127.0.0.1:1".into(),
                auth_file: dir.join("auth.json"),
                log_file: dir.join("service.log"),
                host_pid: 1,
                core_pid: 2,
                state: areal_protocol::service::State::Stopped,
            },
            cleanup_confirmed: true,
        };
        write_stop_receipt(&dir, &conflicting).unwrap();
        assert!(matches!(
            check_admitted_stop_receipt(&dir, &identity),
            AdmittedStopCheck::Unknown(_)
        ));
        assert!(has_admitted_stop_receipt(&dir, &identity).is_err());
    }

    #[test]
    fn read_and_read_bytes_reject_fifo_without_blocking() {
        let root = tempfile::tempdir().unwrap();
        let fifo = root.path().join("no-writer.json");
        let c_fifo = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
        // 在独立 OS 线程上执行读取、由主测试线程独立计时，确保若 open() 回归阻塞可在 2s 内明确失败而非永久挂起。
        let (tx, rx) = std::sync::mpsc::channel();
        let fifo_worker = fifo.clone();
        let handle = std::thread::spawn(move || {
            let r1 = read::<serde_json::Value>(&fifo_worker).is_err();
            let r2 = read_bytes(&fifo_worker).is_err();
            let _ = tx.send((r1, r2));
        });
        let (read_err, bytes_err) = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("FIFO open blocked beyond 2s timeout");
        handle.join().unwrap();
        assert!(read_err);
        assert!(bytes_err);
    }

    #[test]
    fn read_handles_multi_kilobyte_json_and_enforces_256_kib_limit() {
        let root = tempfile::tempdir().unwrap();
        let ok_path = root.path().join("ok.json");
        let payload = serde_json::json!({
            "blob": "a".repeat(32 * 1024),
            "nested": { "items": [1, 2, 3, 4] }
        });
        write(&ok_path, &payload).unwrap();
        let parsed: serde_json::Value = read(&ok_path).unwrap();
        assert_eq!(parsed, payload);

        let oversized_path = root.path().join("oversized.json");
        let oversized = serde_json::json!({ "blob": "x".repeat(260 * 1024) });
        write(&oversized_path, &oversized).unwrap();
        let err = read::<serde_json::Value>(&oversized_path).unwrap_err();
        assert!(err.to_string().contains("256 KiB"), "{err:#}");
    }

    #[test]
    fn quarantine_corrupt_config_preserves_bytes_as_private_backup() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("library.json");
        std::fs::write(&config, b"{broken-json").unwrap();
        let backup = quarantine_corrupt_config(&config).unwrap().unwrap();
        assert!(!config.exists());
        assert_eq!(std::fs::read(&backup).unwrap(), b"{broken-json");
        assert_eq!(std::fs::metadata(&backup).unwrap().mode() & 0o777, 0o600);
        let link = root.path().join("link.json");
        symlink(&backup, &link).unwrap();
        assert!(quarantine_corrupt_config(&link).is_err());
    }

    #[test]
    fn rotating_log_appends_rotates_bounded_backups_and_rejects_symlinks() {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        private_dir(&home).unwrap();
        let log = home.join("host.log");

        // 首次打开追加写入，二次打开不得截断覆盖已有现场。
        {
            let mut f = open_rotating_log(&log, 64, 3).unwrap();
            writeln!(f, "first-line").unwrap();
        }
        {
            let mut f = open_rotating_log(&log, 64, 3).unwrap();
            writeln!(f, "second-line").unwrap();
        }
        let body = std::fs::read_to_string(&log).unwrap();
        assert!(body.contains("first-line"));
        assert!(body.contains("second-line"));

        // 超过阈值后按 .1/.2/.3 轮转且不超过 backups 个备份。
        for i in 0..5 {
            let mut f = open_rotating_log(&log, 16, 3).unwrap();
            writeln!(f, "payload-chunk-{i:02}-0123456789abcdef").unwrap();
        }
        assert!(home.join("host.log.1").exists());
        assert!(home.join("host.log.2").exists());
        assert!(home.join("host.log.3").exists());
        assert!(!home.join("host.log.4").exists());

        // 拒绝符号链接目标（包含直接轮转与打开两条路径）。
        let sym = home.join("sym.log");
        symlink(&log, &sym).unwrap();
        assert!(rotate_log_if_needed(&sym, 64, 3).is_err());
        assert!(open_rotating_log(&sym, 64, 3).is_err());

        // 历史 0644 普通日志在打开与超过阈值轮转时均收窄为 0600，而 0666（o+w）无论大小均拒绝且不得轮转为 .1。
        let existing = home.join("existing.log");
        std::fs::write(&existing, b"old-log\n").unwrap();
        std::fs::set_permissions(&existing, std::fs::Permissions::from_mode(0o644)).unwrap();
        open_rotating_log(&existing, 1024, 3).unwrap();
        assert_eq!(std::fs::metadata(&existing).unwrap().mode() & 0o7777, 0o600);

        let large_existing = home.join("large-existing.log");
        std::fs::write(&large_existing, vec![b'x'; 128]).unwrap();
        std::fs::set_permissions(&large_existing, std::fs::Permissions::from_mode(0o644)).unwrap();
        open_rotating_log(&large_existing, 64, 3).unwrap();
        assert_eq!(
            std::fs::metadata(home.join("large-existing.log.1"))
                .unwrap()
                .mode()
                & 0o7777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(&large_existing).unwrap().mode() & 0o7777,
            0o600
        );

        std::fs::set_permissions(&existing, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(open_rotating_log(&existing, 1024, 3).is_err());

        let large_world_writable = home.join("large-ww.log");
        std::fs::write(&large_world_writable, vec![b'y'; 128]).unwrap();
        std::fs::set_permissions(
            &large_world_writable,
            std::fs::Permissions::from_mode(0o666),
        )
        .unwrap();
        assert!(open_rotating_log(&large_world_writable, 64, 3).is_err());
        assert!(!home.join("large-ww.log.1").exists());
    }
}
