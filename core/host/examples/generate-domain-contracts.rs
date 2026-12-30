use anyhow::{Result, bail};
use std::path::{Path, PathBuf};

fn default_out_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("workspace root")
        .join("clients/nsh/generated/domains")
}

fn main() -> Result<()> {
    let mut check_only = false;
    let mut out_dir: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" => check_only = true,
            "--out-dir" => {
                let Some(val) = args.next() else {
                    bail!("missing directory path after --out-dir");
                };
                out_dir = Some(PathBuf::from(val));
            }
            other => {
                bail!("unknown argument `{other}` (expected `--check` and/or `--out-dir <DIR>`)")
            }
        }
    }
    let dir = out_dir.unwrap_or_else(default_out_dir);
    let paths = areal_host::sync_domain_contracts(&dir, check_only)?;
    if check_only {
        println!(
            "[domain-contracts] --check OK ({} files verified in {})",
            paths.len(),
            dir.display()
        );
    } else {
        println!(
            "[domain-contracts] generated {} files in {}",
            paths.len(),
            dir.display()
        );
    }
    Ok(())
}
