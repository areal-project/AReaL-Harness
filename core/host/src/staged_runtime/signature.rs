//! 信任锚来自正在运行的发行入口，不能从待登记的包中自行声明。
use super::*;
use std::time::Duration;

async fn codesign(path: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = tokio::process::Command::new("/usr/bin/codesign");
    cmd.kill_on_drop(true).args(args).arg(path);
    let output = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .context("runtime signature verification timed out")??;
    ensure!(
        output.status.success(),
        "runtime signature verification failed for {}",
        path.display()
    );
    Ok(String::from_utf8(output.stderr)?)
}

pub(super) async fn team(executable: &Path) -> Result<String> {
    let details = codesign(executable, &["-dv", "--verbose=4"]).await?;
    let team = details
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|id| {
            id.len() == 10
                && id
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
        .context("missing release signer")?;
    signed(executable, team, "org.areal.harness.core", false).await?;
    Ok(team.to_owned())
}

async fn signed(path: &Path, team: &str, id: &str, deep: bool) -> Result<()> {
    let requirement = format!(
        r#"=anchor apple generic and identifier "{id}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "{team}""#
    );
    let mut args = vec!["--verify", "--strict", "-R", &requirement];
    if deep {
        args.push("--deep");
    }
    codesign(path, &args).await?;
    Ok(())
}

pub(super) async fn source(resources: &Path, team: &str) -> Result<()> {
    let app = resources
        .parent()
        .and_then(Path::parent)
        .context("missing app root")?;
    signed(app, team, "org.areal.harness.gui", true).await?;
    signed(
        &resources.join("areal-core/bin/areal"),
        team,
        "org.areal.harness.core",
        false,
    )
    .await
}

pub(super) async fn staged(root: &Path, team: &str) -> Result<()> {
    let resources = root.join(RES);
    let bin = resources.join("areal-core/bin");
    let runtime = areal_local_service::runtime_bin_dir(&bin);
    let browser = resources.join("areal-browser");
    for (path, id) in [
        (bin.join("areal"), "org.areal.harness.core"),
        (runtime.join("areal-runtime"), "org.areal.harness.runtime"),
        (
            runtime.join("areal-runtime-fs"),
            "org.areal.harness.runtime-fs",
        ),
        (
            browser.join("areal-browser-worker"),
            "org.areal.harness.browser.worker",
        ),
        (browser.join("node"), "org.areal.harness.browser.node"),
    ] {
        signed(&path, team, id, false).await?;
    }
    signed(
        &browser.join("Browser.app"),
        team,
        "com.google.chrome.for.testing",
        true,
    )
    .await
}
