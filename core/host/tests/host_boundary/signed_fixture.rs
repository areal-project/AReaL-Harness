// Preserve a developer-signed executable. For ad-hoc linker output, sign a
// private inode so neither the linker cache nor another test can replace it.
pub fn executable(source: &std::path::Path, dir: &std::path::Path) -> std::path::PathBuf {
    use std::process::Command;
    let signature = Command::new("/usr/bin/codesign")
        .arg("-dvv")
        .arg(source)
        .output()
        .unwrap();
    if signature.status.success()
        && String::from_utf8_lossy(&signature.stderr).contains("Authority=")
    {
        return source.to_owned();
    }
    let copy = dir.join("signed-fixture");
    if !copy.exists() {
        std::fs::copy(source, &copy).unwrap();
        assert!(
            Command::new("/usr/bin/codesign")
                .args(["--force", "-s", "-"])
                .arg(&copy)
                .status()
                .unwrap()
                .success()
        );
    }
    copy
}
