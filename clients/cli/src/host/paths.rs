use anyhow::{Context, Result, ensure};
use areal_local_service::storage::{canonical_pending, control_socket};
use serde::Serialize;
use std::{collections::BTreeMap, env, path::PathBuf};

#[derive(Serialize)]
struct Location {
    path: PathBuf,
    source: String,
}

type Paths = BTreeMap<&'static str, Location>;

impl Location {
    fn new(path: PathBuf, source: impl Into<String>) -> Self {
        Self {
            path,
            source: source.into(),
        }
    }
}

fn explicit(name: &str) -> Result<Option<PathBuf>> {
    env::var_os(name)
        .map(|raw| {
            let path = PathBuf::from(raw);
            ensure!(path.is_absolute(), "{name} must be absolute");
            canonical_pending(&path)
        })
        .transpose()
}

fn cli_paths() -> Result<Paths> {
    let (raw, service_source) = areal_local_service::raw_home_with_source()?;
    let (config, config_source) = areal_config::config_home(&areal_config::ConfigInputs {
        homedir: env::home_dir(),
        cwd: env::current_dir()?,
        env: env::vars_os().collect(),
        ..Default::default()
    })?;
    let config_source = match config_source {
        areal_config::ConfigSource::Env { name } => name,
        other => other.to_string(),
    };
    let service = canonical_pending(&raw)?;
    let socket = control_socket(&service.join("host"))?;
    let (core, binary_source) = match explicit("AREAL_CORE_BIN")? {
        Some(path) => (path, "AREAL_CORE_BIN"),
        None => (env::current_exe()?.canonicalize()?, "currentExecutable"),
    };
    let bin = core.parent().context("Core binary directory unavailable")?;
    let runtime = areal_local_service::runtime_bin_dir(bin).join("areal-runtime");
    let mut paths = Paths::from([
        ("serviceHome", Location::new(service, service_source)),
        (
            "configHome",
            Location::new(canonical_pending(&config)?, config_source),
        ),
        ("socket", Location::new(socket, "serviceHome")),
        ("core", Location::new(core, binary_source)),
        (
            "runtime",
            Location::new(canonical_pending(&runtime)?, "core"),
        ),
    ]);
    if let Some(profile) = explicit("AREAL_GUI_USER_DATA")? {
        paths.insert("profile", Location::new(profile, "AREAL_GUI_USER_DATA"));
    }
    if let Some(home) = explicit("AREAL_CORE_HOME")? {
        paths.insert("coreHome", Location::new(home, "AREAL_CORE_HOME"));
    } else if let Some(profile) = paths.get("profile") {
        paths.insert(
            "coreHome",
            Location::new(
                canonical_pending(&profile.path.join("areal-core"))?,
                "profile",
            ),
        );
    }
    Ok(paths)
}

pub(super) fn print(json: bool) -> Result<()> {
    let paths = cli_paths()?;
    if json {
        println!("{}", serde_json::to_string_pretty(&paths)?);
    } else {
        for (name, entry) in paths {
            println!("{name}\t{}\t({})", entry.path.display(), entry.source);
        }
    }
    Ok(())
}
