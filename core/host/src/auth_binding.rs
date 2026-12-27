//! 每代持锁发布一次。仅用于验证身份，不作为启动、退出或跨重启的存活证据。
use crate::HostIdentity;
use anyhow::{Result, ensure};
use areal_local_service::storage;
use areal_protocol::local::{BindingProof, paths_match};
use serde::{Deserialize, Serialize};
use std::{fs::File, os::unix::fs::MetadataExt, path::Path};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    pub identity: HostIdentity,
    #[serde(rename = "bootUUID")]
    boot: String,
    uid: u32,
    lock: (u64, u64),
    executable: (u64, u64),
    token_digest: String,
}

#[cfg(target_os = "macos")]
fn boot() -> Result<String> {
    let mut bytes = [0u8; 64];
    let mut n = bytes.len();
    ensure!(
        unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                bytes.as_mut_ptr().cast(),
                &mut n,
                std::ptr::null_mut(),
                0,
            )
        } == 0,
        "boot identity unavailable"
    );
    Ok(
        uuid::Uuid::parse_str(std::str::from_utf8(&bytes[..n])?.trim_end_matches('\0'))?
            .to_string(),
    )
}
#[cfg(not(target_os = "macos"))]
fn boot() -> Result<String> {
    Ok(
        uuid::Uuid::parse_str(std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim())?
            .to_string(),
    )
}
fn inode(file: &File) -> Result<(u64, u64)> {
    let meta = file.metadata()?;
    Ok((meta.dev(), meta.ino()))
}
impl Binding {
    pub fn new(identity: &HostIdentity, owner: &File, token: &str) -> Result<Self> {
        Ok(Self {
            identity: identity.clone(),
            boot: boot()?,
            uid: unsafe { libc::geteuid() },
            lock: inode(owner)?,
            executable: inode(&File::open(std::env::current_exe()?)?)?,
            token_digest: storage::digest(token.as_bytes()),
        })
    }
    fn proof(&self) -> BindingProof<'_> {
        BindingProof {
            uid: self.uid,
            lock: self.lock,
            boot: &self.boot,
            token_digest: &self.token_digest,
        }
    }
    pub fn check_owner(&self, owner: &File) -> Result<()> {
        ensure!(
            self.proof()
                .owner_matches(unsafe { libc::geteuid() }, inode(owner)?),
            "Host binding owner changed"
        );
        Ok(())
    }
    pub fn verify(&self, home: &Path, owner: &File, token: &str) -> Result<HostIdentity> {
        self.check_owner(owner)?;
        let dir = home.join("host");
        ensure!(
            self.proof()
                .credentials_match(&boot()?, &storage::digest(token.as_bytes()))
                && paths_match(
                    &dir,
                    &storage::control_socket(&dir)?,
                    &self.identity.socket_path,
                    &self.identity.auth_file
                ),
            "Host authentication binding changed"
        );
        Ok(self.identity.clone())
    }
    #[cfg(target_os = "macos")]
    pub fn check_executable(&self) -> Result<()> {
        ensure!(
            self.executable == inode(&File::open(std::env::current_exe()?)?)?,
            crate::wire::error(
                "credentialHostRestartRequired",
                "Host executable was replaced on disk; restart the background Host"
            )
        );
        Ok(())
    }
}
