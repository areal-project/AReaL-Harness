//! macOS 本机控制连接。只有在文件绑定和内核对端身份都通过后才交出令牌。
use areal_protocol::local::{BindingProof, control_socket_path, paths_match, peer_matches};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufReader, Read},
    os::unix::{
        fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
        io::AsRawFd,
        net::UnixStream,
    },
    path::Path,
    time::Duration,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn is_private(meta: &fs::Metadata) -> bool {
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
}

fn read(path: &Path) -> Result<Value> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !is_private(&meta) || !meta.is_file() {
        return Err("unsafe descriptor".into());
    }
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err("oversize descriptor".into());
    }
    Ok(serde_json::from_slice(&bytes)?)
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

pub fn connect(home: &Path) -> Result<(BufReader<UnixStream>, Value, Value)> {
    if !home.is_absolute() {
        return Err("home".into());
    }
    for dir in [home, &home.join("host")] {
        let meta = fs::symlink_metadata(dir)?;
        if !meta.is_dir() || !is_private(&meta) {
            return Err("unsafe directory".into());
        }
    }
    let canonical = home.canonicalize()?;
    let dir = canonical.join("host");
    let binding = read(&dir.join("auth-binding.json"))?;
    let desc = &binding["identity"];
    let lock = fs::symlink_metadata(canonical.join("host.lock"))?;
    let token = read(&dir.join("auth.json"))?;
    let user = unsafe { libc::geteuid() };
    let proof = BindingProof::deserialize(&binding).map_err(|_| "invalid binding")?;
    let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    if !lock.is_file()
        || !is_private(&lock)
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
        if !fallback.is_dir() || !is_private(&fallback) {
            return Err("unsafe socket directory".into());
        }
    }
    let meta = fs::symlink_metadata(&path)?;
    let bound_path = |key: &str| {
        desc[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(Path::new)
            .ok_or("missing field")
    };
    if desc["version"] != 1
        || !paths_match(
            &dir,
            &path,
            bound_path("socketPath")?,
            bound_path("authFile")?,
        )
        || !is_private(&meta)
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

#[cfg(test)]
mod tests;
