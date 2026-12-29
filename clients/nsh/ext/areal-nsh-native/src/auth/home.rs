//! 只收窄旧版 Host 根目录。子目录和凭据仍由 UDS 在每次连接时独立校验。
use std::{
    fs::{self, Metadata, OpenOptions, Permissions},
    io::{Error, ErrorKind, Result},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
};

fn reject(role: &str, reason: &str) -> Error {
    Error::new(
        ErrorKind::PermissionDenied,
        format!("{role} {reason}. Use a directory owned by the current user with mode 0700."),
    )
}

fn validate(role: &str, meta: &Metadata) -> Result<()> {
    let reason = if meta.is_symlink() {
        "is a symbolic link"
    } else if !meta.is_dir() {
        "is not a directory"
    } else if meta.uid() != unsafe { libc::geteuid() } {
        "belongs to another user"
    } else if meta.mode() & 0o002 != 0 {
        "is world-writable"
    } else if meta.mode() & 0o7000 != 0 {
        "has special permission bits"
    } else {
        return Ok(());
    };
    Err(reject(role, reason))
}

pub(super) fn prepare(home: &Path) -> Result<()> {
    const HOME: &str = "Host home";
    const HOST: &str = "Host subdirectory";
    if !home.is_absolute() {
        return Err(reject(HOME, "must be an absolute path"));
    }
    // 去掉末尾的斜线，避免系统在 lstat/open 前解引用最后一级链接。
    let home = home.components().as_path();
    let named = fs::symlink_metadata(home)?;
    validate(HOME, &named)?;
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(home)
        .map_err(|_| reject(HOME, "cannot be opened safely"))?;
    let meta = directory.metadata()?;
    validate(HOME, &meta)?;
    let same = |other: &Metadata| meta.dev() == other.dev() && meta.ino() == other.ino();
    if !same(&named) {
        return Err(reject(HOME, "changed during initialization"));
    }
    // 子目录不合法时，连根目录也不改。缺失时仍交给原有的 ensure-running 创建。
    match fs::symlink_metadata(home.join("host")) {
        Ok(child) => {
            validate(HOST, &child)?;
            if child.mode() & 0o077 != 0 {
                return Err(reject(HOST, "is not private"));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        Err(_) => return Err(reject(HOST, "cannot be checked")),
    }
    if meta.mode() & 0o077 != 0 {
        directory
            .set_permissions(Permissions::from_mode(0o700))
            .map_err(|_| reject(HOME, "could not be secured"))?;
    }
    let after = directory.metadata()?;
    let current = fs::symlink_metadata(home)?;
    validate(HOME, &after)?;
    if !current.is_dir() || !same(&current) || after.mode() & 0o7077 != 0 {
        return Err(reject(HOME, "changed during initialization"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::socket_at;
    use std::env;

    #[test]
    fn probe_checks_both_directories_before_narrowing_home() {
        use std::os::unix::fs::symlink;
        let root = env::temp_dir().join(format!("nsh-probe-{}", std::process::id()));
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let set = |path: &Path, mode| {
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap()
        };
        let mode = |path: &Path| fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777;
        let mut failures = Vec::new();
        for (index, (parent, child, link, reason)) in [
            (0o700, 0o700, "", ""),
            (0o755, 0o700, "", ""),
            (0o775, 0o700, "", ""),
            (0o755, 0o700, "home", "Host home is a symbolic link"),
            (0o777, 0o700, "", "Host home is world-writable"),
            (0o757, 0o700, "", "Host home is world-writable"),
            (0o1755, 0o700, "", "Host home has special permission bits"),
            (0o755, 0o755, "", "Host subdirectory is not private"),
            (0o755, 0o700, "host", "Host subdirectory is a symbolic link"),
        ]
        .into_iter()
        .enumerate()
        {
            let tmp = root.join(index.to_string());
            let real = tmp.join("real");
            let host = real.join(if link == "host" { "target" } else { "host" });
            fs::create_dir_all(&host).unwrap();
            set(&tmp, 0o1777);
            set(&real, parent);
            set(&host, child);
            let home = if link == "home" {
                tmp.join("link")
            } else {
                real.clone()
            };
            if link == "home" {
                symlink(&real, &home).unwrap();
            }
            if link == "host" {
                symlink(&host, real.join("host")).unwrap();
            }
            // 空目录通过 UDS 目录校验后才会读取尚未创建的绑定文件。
            let error = socket_at(&home).unwrap_err();
            let ok = if reason.is_empty() {
                error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    && mode(&real) == 0o700
            } else {
                error
                    .downcast_ref::<Error>()
                    .is_some_and(|e| e.kind() == ErrorKind::PermissionDenied)
                    && error.to_string().contains(reason)
                    && error.to_string().contains("0700")
                    && mode(&real) == parent
            };
            if !ok || mode(&host) != child {
                failures.push((index, error.to_string(), mode(&real)));
            }
        }
        fs::remove_dir_all(root).unwrap();
        assert!(failures.is_empty(), "{failures:?}");
    }
}
