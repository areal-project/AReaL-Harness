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
    let browser = resources.join("browser");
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
        &browser.join(areal_local_service::distribution::CHROMIUM_ROOT),
        team,
        "com.google.chrome.for.testing",
        true,
    )
    .await
}

#[cfg(test)]
pub(super) fn test_key() -> ring::signature::Ed25519KeyPair {
    ring::signature::Ed25519KeyPair::from_seed_unchecked(&[37; 32]).unwrap()
}

pub(super) fn verify_manifest(bytes: &[u8], signature: &[u8]) -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let key = match option_env!("AREAL_HOST_RUNTIME_PUBLIC_KEY") {
        Some(encoded) => STANDARD.decode(encoded)?,
        #[cfg(test)]
        None => {
            use ring::signature::KeyPair;
            test_key().public_key().as_ref().to_vec()
        }
        #[cfg(not(test))]
        None => anyhow::bail!("missing Host runtime trust anchor"),
    };
    ensure!(key.len() == 32, "invalid Host runtime trust anchor");
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
        .verify(bytes, signature)
        .map_err(|_| anyhow::anyhow!("invalid Host runtime signature"))
}
