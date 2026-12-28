//! 离线 macOS 应用包占用检测（libproc `proc_pidpath`）与 `codesign --verify --deep --strict` 校验。

use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn proc_listallpids(buffer: *mut libc::c_void, buffersize: libc::c_int) -> libc::c_int;
    fn proc_pidpath(pid: libc::c_int, buffer: *mut libc::c_void, buffersize: u32) -> libc::c_int;
}

#[cfg(any(target_os = "macos", test))]
fn list_pids(mut list: impl FnMut(&mut [i32]) -> i32) -> Result<Vec<i32>, String> {
    let size = list(&mut []);
    if size <= 0 {
        return Err("Process count unavailable".into());
    }
    let mut capacity = size as usize + 64;
    // 两次系统调用之间进程表可能增长。满缓冲区无法证明扫描完整。
    while capacity <= 1 << 20 {
        let mut pids = vec![0; capacity];
        let count = list(&mut pids);
        if count <= 0 {
            return Err("Process list unavailable".into());
        }
        if (count as usize) < capacity {
            pids.truncate(count as usize);
            return Ok(pids);
        }
        capacity *= 2;
    }
    Err("Incomplete process list".into())
}

#[cfg(target_os = "macos")]
fn live_process_paths() -> Result<Vec<(u32, PathBuf)>, String> {
    let pids = list_pids(|buffer| {
        let ptr = if buffer.is_empty() {
            std::ptr::null_mut()
        } else {
            buffer.as_mut_ptr().cast()
        };
        unsafe { proc_listallpids(ptr, std::mem::size_of_val(buffer) as libc::c_int) }
    })?;
    let mut buf = [0u8; 4096];
    let mut out = Vec::with_capacity(pids.len());
    for pid in pids {
        if pid <= 0 {
            continue;
        }
        let n = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if n > 0 {
            let s = String::from_utf8_lossy(&buf[..n as usize]).into_owned();
            out.push((pid as u32, PathBuf::from(s)));
        }
    }
    Ok(out)
}

#[cfg(not(target_os = "macos"))]
fn live_process_paths() -> Result<Vec<(u32, PathBuf)>, String> {
    Err("Process scan unsupported".into())
}

fn find_holders(bundle: &Path, self_pid: u32, entries: &[(u32, PathBuf)]) -> Vec<(u32, String)> {
    entries
        .iter()
        .filter(|(pid, exe)| *pid != self_pid && exe.starts_with(bundle))
        .map(|(pid, exe)| (*pid, exe.to_string_lossy().into_owned()))
        .collect()
}

pub(crate) fn installed_bundle(exe: &Path) -> Option<&Path> {
    if !exe.is_absolute() || !exe.ends_with("Contents/MacOS/AReaLHarnessNSH") {
        return None;
    }
    let bundle = exe.ancestors().nth(3)?;
    (bundle.extension()? == "app").then_some(bundle)
}

pub(crate) fn check_bundle_holders(bundle_path: &str) -> Result<String, String> {
    let raw = Path::new(bundle_path);
    if bundle_path.is_empty() || !raw.is_absolute() {
        return Err("Bundle path must be absolute".into());
    }
    let target = raw.canonicalize().unwrap_or_else(|_| raw.to_path_buf());
    let entries = live_process_paths()?;
    let holders = find_holders(&target, std::process::id(), &entries);
    let list: Vec<_> = holders
        .iter()
        .map(|(pid, path)| json!({ "pid": pid, "path": path }))
        .collect();
    Ok(json!({
        "blocked": !list.is_empty(),
        "bundlePath": target.to_string_lossy(),
        "holders": list,
    })
    .to_string())
}

pub(crate) fn verify_bundle_codesign(bundle_path: &str) -> Result<String, String> {
    let raw = Path::new(bundle_path);
    if bundle_path.is_empty() || !raw.is_absolute() {
        return Err("Bundle path must be absolute".into());
    }
    if !raw.exists() {
        return Ok(json!({
            "valid": false,
            "bundlePath": bundle_path,
            "detail": "Bundle path does not exist",
        })
        .to_string());
    }
    let out = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(raw)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("codesign invocation failed: {e}"))?;
    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Ok(json!({
        "valid": out.status.success(),
        "bundlePath": bundle_path,
        "detail": if out.status.success() { "valid".to_owned() } else { detail },
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn installed_bundle_excludes_development_helpers() {
        assert_eq!(
            installed_bundle(Path::new(
                "/Applications/Example.app/Contents/MacOS/AReaLHarnessNSH"
            )),
            Some(Path::new("/Applications/Example.app"))
        );
        for path in [
            "/tmp/nsh-app-test",
            "/tmp/Example.app/Contents/MacOS/nsh-app-test",
            "/tmp/stage/Contents/MacOS/AReaLHarnessNSH",
        ] {
            assert_eq!(installed_bundle(Path::new(path)), None);
        }
    }

    #[test]
    fn bundle_holder_detects_active_holder_and_ignores_self_and_sibling_prefix() {
        let bundle = Path::new("/Applications/AReaLHarnessNSH.app");
        let entries = vec![
            (
                100,
                PathBuf::from("/Applications/AReaLHarnessNSH.app/Contents/MacOS/AReaLHarnessNSH"),
            ),
            (
                200,
                PathBuf::from(
                    "/Applications/AReaLHarnessNSH.app/Contents/Resources/areal-core/bin/areal",
                ),
            ),
            (
                300,
                PathBuf::from(
                    "/Applications/AReaLHarnessNSH.app-staging/Contents/MacOS/AReaLHarnessNSH",
                ),
            ),
            (400, PathBuf::from("/usr/bin/true")),
        ];
        let holders = find_holders(bundle, 100, &entries);
        assert_eq!(holders.len(), 1);
        assert_eq!(holders[0].0, 200);
        assert!(holders[0].1.ends_with("areal-core/bin/areal"));
    }

    #[test]
    fn process_scan_retries_full_buffers_and_rejects_failed_reads() {
        assert!(list_pids(|_| -1).is_err());
        assert!(list_pids(|buffer| if buffer.is_empty() { 1 } else { 0 }).is_err());
        let mut sizes = Vec::new();
        let pids = list_pids(|buffer| {
            sizes.push(buffer.len());
            match sizes.len() {
                1 => 1,
                2 => buffer.len() as i32,
                _ => {
                    buffer[0] = 42;
                    1
                }
            }
        })
        .unwrap();
        assert_eq!(pids, [42]);
        assert!(sizes[2] > sizes[1]);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unsupported_scan_does_not_clear_bundle() {
        assert!(check_bundle_holders("/tmp/example.app").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn check_bundle_holders_rejects_relative_path_and_resolves_live_process() {
        assert!(check_bundle_holders("relative/path.app").is_err());
        let exe = std::env::current_exe().unwrap();
        let parent = exe.parent().unwrap();
        let report: Value =
            serde_json::from_str(&check_bundle_holders(parent.to_str().unwrap()).unwrap()).unwrap();
        assert!(report["bundlePath"].is_string());
        // 当前进程自身不计入外部占用者。
        let self_pid = std::process::id() as u64;
        assert!(
            !report["holders"]
                .as_array()
                .unwrap()
                .iter()
                .any(|h| h["pid"].as_u64() == Some(self_pid))
        );
        #[cfg(target_os = "macos")]
        {
            let live = live_process_paths().unwrap();
            assert!(live.iter().any(|(pid, _)| *pid == std::process::id()));
        }
    }

    #[test]
    fn verify_bundle_codesign_validates_signed_binary_and_rejects_unsigned_or_missing() {
        assert!(verify_bundle_codesign("relative.app").is_err());
        let missing: Value =
            serde_json::from_str(&verify_bundle_codesign("/nonexistent/areal-stage4.app").unwrap())
                .unwrap();
        assert_eq!(missing["valid"], false);

        let unsigned_path =
            std::env::temp_dir().join(format!("areal-stage4-unsigned-{}.bin", std::process::id()));
        std::fs::write(&unsigned_path, b"not a signed mach-o binary").unwrap();
        let unsigned: Value =
            serde_json::from_str(&verify_bundle_codesign(unsigned_path.to_str().unwrap()).unwrap())
                .unwrap();
        let _ = std::fs::remove_file(&unsigned_path);
        assert_eq!(unsigned["valid"], false);

        #[cfg(target_os = "macos")]
        {
            let signed: Value =
                serde_json::from_str(&verify_bundle_codesign("/usr/bin/true").unwrap()).unwrap();
            assert_eq!(signed["valid"], true);
        }
    }
}
