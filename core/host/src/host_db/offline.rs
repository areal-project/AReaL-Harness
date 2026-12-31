//! Offline Host migration and immutable route receipts from already upgraded workbenches.
use crate::ProjectRegistration;
use anyhow::{Context, Result, ensure};
use areal_local_service::{inventory as manifest, storage};
use fs2::FileExt;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};
const DONE: &str = "host/cutover-v2.json";
pub(crate) fn binding(r: &ProjectRegistration) -> Result<String> {
    Ok(storage::digest(&serde_json::to_vec(&(
        &r.project_id,
        &r.source,
        &r.workspace,
        &r.data_dir,
    ))?))
}
pub fn offline(
    home: &Path,
    roots: &[(PathBuf, PathBuf)],
    selection: Option<&str>,
    list: bool,
) -> Result<Value> {
    if list {
        return Ok(
            json!({"sources":roots.iter().map(|(profile,root)|json!({"profile":profile,"root":root})).collect::<Vec<_>>()}),
        );
    }
    if let Some(source) = selection {
        ensure!(
            roots
                .iter()
                .any(|(profile, root)| Path::new(source) == profile || Path::new(source) == root)
                || Path::new(source).is_dir(),
            "unknown profile"
        );
    }
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    crate::host_db::activate(home, &lock)?;
    check_inventory(home)?;
    Ok(json!({"phase":"committed","projects":routes(home)?.len()}))
}
pub(crate) fn check_inventory(home: &Path) -> Result<()> {
    if manifest::tracked(home)? {
        manifest::recover(home)?;
        manifest::load(home)?;
    }
    Ok(())
}
pub fn profile_roots(home: &Path) -> Result<Vec<(PathBuf, PathBuf)>> {
    let declared = std::env::var_os("AREAL_GUI_USER_DATA").map(PathBuf::from);
    let default = std::env::home_dir()
        .filter(|p| {
            storage::canonical_pending(&p.join(".areal"))
                .ok()
                .as_deref()
                == Some(home)
        })
        .map(|p| p.join("Library/Application Support/AReaL Harness GUI"));
    let mut roots = Vec::new();
    for profile in declared.iter().chain(default.iter()) {
        let p = storage::canonical_pending(profile)?;
        roots.push((p.clone(), p.join("areal-core")));
    }
    if let Some(core) = std::env::var_os("AREAL_CORE_HOME") {
        let root = storage::canonical_pending(Path::new(&core))?;
        let profile = roots
            .first()
            .map(|r| r.0.clone())
            .unwrap_or_else(|| root.join(".profile"));
        roots.push((profile, root));
    }
    Ok(roots)
}

pub(crate) fn routes(
    home: &Path,
) -> Result<BTreeMap<String, (ProjectRegistration, ProjectRegistration)>> {
    Ok(read_routes(home)?
        .into_iter()
        .map(|(id, (old, new, _))| (id, (old, new)))
        .collect())
}

pub(crate) fn remote_aliases(
    home: &Path,
) -> Result<BTreeMap<String, (ProjectRegistration, String)>> {
    Ok(read_routes(home)?
        .into_iter()
        .filter_map(|(id, (_, new, alias))| Some((id, (new, alias?))))
        .collect())
}

type RouteIdentity = (ProjectRegistration, ProjectRegistration, Option<String>);
fn read_routes(home: &Path) -> Result<BTreeMap<String, RouteIdentity>> {
    let mut routes = BTreeMap::new();
    if !home.join(DONE).try_exists()? {
        return Ok(routes);
    }
    let done =
        storage::read_optional::<Value>(&home.join(DONE))?.context("missing workbench receipt")?;
    let map = storage::read_optional::<Value>(&home.join("host/workbench-identities-v2.json"))?
        .context("missing workbench identities")?;
    ensure!(
        map["version"] == 2
            && done["version"] == 2
            && map["host_owner_id"] == done["host_owner_id"]
            && map["job"] == done["job"]
            && map["quarantine"] == done["quarantine"]
            && done["phase"] == "committed",
        "incomplete workbench publication"
    );
    for pair in map["routes"]
        .as_array()
        .context("missing workbench routes")?
    {
        let old: ProjectRegistration = serde_json::from_value(pair["old"].clone())?;
        let new: ProjectRegistration = serde_json::from_value(pair["new"].clone())?;
        ensure!(
            old.project_id == new.project_id
                && old.workspace == new.workspace
                && old.source == new.source
                && pair["new_binding"] == binding(&new)?
                && pair["old_binding"] == binding(&old)?,
            "invalid workbench route"
        );
        ensure!(
            routes
                .insert(
                    old.project_id.clone(),
                    (old, new, serde_json::from_value(pair["old_alias"].clone())?)
                )
                .is_none(),
            "duplicate route"
        );
    }
    ensure!(
        done["projects"] == routes.len(),
        "incomplete workbench routes"
    );
    Ok(routes)
}

pub(crate) fn owner(home: &Path) -> Result<Option<(String, String)>> {
    if !home.join(DONE).try_exists()? {
        return Ok(None);
    }
    let Some(done) = storage::read_optional::<Value>(&home.join(DONE))? else {
        return Ok(None);
    };
    let Some(old) = done["source"]["id"].as_str() else {
        return Ok(None);
    };
    let new = done["host_owner_id"]
        .as_str()
        .context("missing Host owner")?;
    crate::wire::request_id(new)?;
    ensure!(done["phase"] == "committed" && done["version"] == 2);
    Ok(Some((old.into(), new.into())))
}

pub(crate) fn quarantined(home: &Path) -> Result<BTreeSet<String>> {
    let Some(done) = storage::read_optional::<Value>(&home.join(DONE))? else {
        return Ok(BTreeSet::new());
    };
    if done.get("quarantine").is_none() {
        return Ok(BTreeSet::new());
    }
    Ok(serde_json::from_value(
        done["quarantine"]["projects"].clone(),
    )?)
}

// 停机恢复须先排除尚未发布的旧登记，不能仅凭项目文件认领。
pub(crate) fn unpublished_reserved(home: &Path, project: &str) -> Result<bool> {
    crate::workbench_owner::WorkbenchOwner::reader(home).import_reserved(project)
}
