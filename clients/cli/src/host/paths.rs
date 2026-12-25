//! 诊断当前 CLI 的解析结果。安装版桌面可能另选活动空间，不能据此改写 CLI 的双 home。
use anyhow::{Context, Result, ensure};
use areal_local_service::storage::{canonical_pending, control_socket};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    env,
    path::{Path, PathBuf},
};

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

fn desktop_space() -> Result<Option<(String, Paths)>> {
    if [
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
        "AREAL_CORE_USER_HOME",
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
    ]
    .iter()
    .any(|key| env::var_os(key).is_some())
    {
        return Ok(None);
    }
    let active = areal_host::active_space()?;
    let Some(id) = active["spaceId"].as_str() else {
        return Ok(None);
    };
    let space = areal_host::resolve_space(id)?;
    ensure!(
        space["spaceId"] == id && space["manifestDigest"] == active["manifestDigest"],
        "active space changed"
    );
    let mut paths = Paths::new();
    for (name, key) in [
        ("serviceHome", "hostHome"),
        ("configHome", "configHome"),
        ("coreHome", "coreHome"),
        ("profile", "profile"),
    ] {
        let path = Path::new(space[key].as_str().context("missing active space path")?);
        paths.insert(name, Location::new(canonical_pending(path)?, "activeSpace"));
    }
    let socket = control_socket(&paths["serviceHome"].path.join("host"))?;
    paths.insert("socket", Location::new(socket, "serviceHome"));
    Ok(Some((id.to_owned(), paths)))
}

pub(super) fn print(json: bool) -> Result<()> {
    let paths = cli_paths()?;
    let desktop = desktop_space()?;
    if json {
        let mut result = serde_json::to_value(paths)?;
        if let Some((id, paths)) = desktop {
            result["activeSpace"] = serde_json::json!({"spaceId":id,"paths":paths});
        }
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        let show = |paths: Paths| {
            for (name, entry) in paths {
                println!("{name}\t{}\t({})", entry.path.display(), entry.source);
            }
        };
        show(paths);
        if let Some((id, paths)) = desktop {
            println!("Desktop space {id}");
            show(paths);
        }
    }
    Ok(())
}
