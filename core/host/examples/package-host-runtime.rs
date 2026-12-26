//! 对已组装的 payload 和已签名的原生程序生成独立 Host 的发行清单。
use anyhow::{Context, Result};
use ring::signature::Ed25519KeyPair;
use std::{io::Read, path::PathBuf};

fn main() -> Result<()> {
    let root = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .context("expected package root")?,
    );
    let mut der = Vec::new();
    std::io::stdin().take(4096).read_to_end(&mut der)?;
    let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der)
        .map_err(|_| anyhow::anyhow!("invalid Ed25519 signing key"))?;
    der.fill(0);
    println!("{}", areal_host::seal_host_runtime(&root, &key)?);
    Ok(())
}
