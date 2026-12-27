use super::*;
use serde_json::json;
use std::os::unix::{
    fs::{PermissionsExt, symlink},
    net::UnixListener,
};
use std::path::PathBuf;

struct Host {
    home: tempfile::TempDir,
    dir: PathBuf,
    binding: Value,
    _listener: UnixListener,
}

fn mode(path: &Path, bits: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
}

impl Host {
    fn new() -> Self {
        let home = tempfile::tempdir_in("/tmp").unwrap();
        mode(home.path(), 0o700);
        let dir = home.path().canonicalize().unwrap().join("host");
        fs::create_dir(&dir).unwrap();
        mode(&dir, 0o700);
        let lock = home.path().join("host.lock");
        fs::write(&lock, []).unwrap();
        mode(&lock, 0o600);
        let lock = lock.metadata().unwrap();
        let path = dir.join("control.sock");
        let listener = UnixListener::bind(&path).unwrap();
        mode(&path, 0o600);
        let auth = dir.join("auth.json");
        fs::write(&auth, json!("fixture").to_string()).unwrap();
        mode(&auth, 0o600);
        let binding = json!({
            "uid": lock.uid(), "lock": [lock.dev(), lock.ino()], "bootUUID": boot_uuid().unwrap(),
            "tokenDigest": format!("{:x}", Sha256::digest(b"fixture")),
            "identity": {"version": 1, "pid": std::process::id(), "socketPath": path, "authFile": auth}
        });
        Self {
            home,
            dir,
            binding,
            _listener: listener,
        }
    }

    fn connect(&self) -> Result<(BufReader<UnixStream>, Value, Value)> {
        let file = self.dir.join("auth-binding.json");
        fs::write(&file, self.binding.to_string())?;
        mode(&file, 0o600);
        connect(self.home.path())
    }
}

#[test]
fn connects_to_bound_peer_with_io_deadlines() {
    let host = Host::new();
    let (io, desc, token) = host.connect().unwrap();
    assert_eq!(desc, host.binding["identity"]);
    assert_eq!(token, "fixture");
    let timeout = Some(Duration::from_secs(3));
    assert_eq!(io.get_ref().read_timeout().unwrap(), timeout);
    assert_eq!(io.get_ref().write_timeout().unwrap(), timeout);
}

#[test]
fn rejects_symlink_even_to_private_token() {
    let host = Host::new();
    let auth = host.dir.join("auth.json");
    fs::rename(&auth, host.dir.join("real")).unwrap();
    symlink("real", auth).unwrap();
    let err = host.connect().unwrap_err();
    assert_eq!(
        err.downcast_ref::<std::io::Error>().unwrap().raw_os_error(),
        Some(libc::ELOOP)
    );
}

#[test]
fn rejects_replaced_lock() {
    let host = Host::new();
    let lock = host.home.path().join("host.lock");
    fs::rename(&lock, lock.with_extension("old")).unwrap();
    fs::write(&lock, []).unwrap();
    mode(&lock, 0o600);
    assert_eq!(host.connect().unwrap_err().to_string(), "invalid binding");
}

#[test]
fn rejects_stale_credentials_or_foreign_owner() {
    for key in ["bootUUID", "tokenDigest", "uid"] {
        let mut host = Host::new();
        host.binding[key] = if key == "uid" {
            json!(u32::MAX)
        } else {
            json!("stale")
        };
        assert_eq!(host.connect().unwrap_err().to_string(), "invalid binding");
    }
}

#[test]
fn rejects_wrong_pid_and_public_socket() {
    let mut host = Host::new();
    host.binding["identity"]["pid"] = json!(std::process::id() + 1);
    assert_eq!(host.connect().unwrap_err().to_string(), "invalid Host peer");
    mode(&host.dir.join("control.sock"), 0o644);
    assert_eq!(host.connect().unwrap_err().to_string(), "invalid socket");
}

#[test]
fn rejects_socket_replaced_with_symlink() {
    let host = Host::new();
    let socket = host.dir.join("control.sock");
    fs::rename(&socket, host.dir.join("other.sock")).unwrap();
    symlink("other.sock", socket).unwrap();
    assert_eq!(host.connect().unwrap_err().to_string(), "invalid socket");
}

#[test]
fn rejects_group_readable_auth() {
    let host = Host::new();
    mode(&host.dir.join("auth.json"), 0o640);
    assert_eq!(host.connect().unwrap_err().to_string(), "unsafe descriptor");
}
