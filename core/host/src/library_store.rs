//! 资料库的同步单写事务：按当前状态应用变更，校验后原子保存。
use super::Host;
use anyhow::{Context, Result};
use areal_local_service::storage;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// Host 原生来源不伪装 GUI profile；已发布 GUI 来源仍只读原位置。
pub(super) fn source_home(host: &Host, source: &str) -> Result<PathBuf> {
    if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
        return Ok(host.home.join("workbench/native"));
    }
    host.registry
        .power_sources()?
        .remove(source)
        .context("RESOURCE_UNAVAILABLE")
}
/// 空工作台可能还没有目录。只在写入时创建，读取默认值不能成为写入的前置条件。
pub(super) fn write_json(path: &Path, value: &impl serde::Serialize) -> Result<()> {
    storage::private_dir(path.parent().context("missing workbench directory")?)?;
    storage::write(path, value)
}

pub(super) fn read_source(host: &Host, source: &str) -> Result<Value> {
    read_path(&source_home(host, source)?.join("library.json"))
}
fn default_library_state() -> Value {
    json!({"projects":{},"threads":{},"projectOrder":[],"sections":[],"sidebarThreadOrder":[],"sidebarRevision":0,"settings":{}})
}

fn read_path(path: &Path) -> Result<Value> {
    let mut state = default_library_state();
    if let Some(bytes) = storage::read_bytes(path)? {
        crate::shell::validate_library(&bytes)?;
        let value: Value = serde_json::from_slice(&bytes)?;
        state
            .as_object_mut()
            .unwrap()
            .extend(value.as_object().context("invalid library")?.clone());
    }
    Ok(state)
}
/// 同步读、计算、校验和原子写入之间不 await，所有领域共用一个写者。
/// 未识别的桌面设置和其它领域元数据始终原样保留；若现有 `library.json` 损坏，
/// 先将其原子备份为 `library.json.corrupt.<ms>.bak` 再写入修复后的配置，避免设置页无法自救。
pub(super) fn change(
    host: &Host,
    source: &str,
    update: impl FnOnce(&mut Value) -> Result<()>,
) -> Result<Value> {
    let home = source_home(host, source)?;
    areal_local_service::storage::private_dir(&home)?;
    let path = home.join("library.json");
    let mut repaired_from_corrupt = false;
    let mut value = match read_path(&path) {
        Ok(value) => value,
        Err(read_error) => {
            // 仅当 library.json 本身存在且属于当前用户但内容损坏时执行备份修复；权限/归属异常继续拒绝。
            let backup = storage::quarantine_corrupt_config(&path).with_context(|| {
                format!("library.json unreadable and could not be backed up: {read_error}")
            })?;
            if let Some(backup_path) = backup {
                let name = backup_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("library.json");
                crate::fault_events::record_and_log(
                    "libraryQuarantined",
                    "host.library_store",
                    "library",
                    name,
                    true,
                );
                repaired_from_corrupt = true;
                default_library_state()
            } else {
                return Err(read_error);
            }
        }
    };
    let original = value.clone();
    let previous = super::library_commands::layout(&value);
    let revision = value["sidebarRevision"]
        .as_u64()
        .context("invalid sidebar revision")?;
    update(&mut value)?;
    if super::library_commands::layout(&value) != previous {
        value["sidebarRevision"] = json!(
            revision
                .checked_add(1)
                .context("sidebar revision exhausted")?
        );
    }
    if value == original && !repaired_from_corrupt {
        return Ok(value);
    }
    let bytes = serde_json::to_vec(&value)?;
    crate::shell::validate_library(&bytes)?;
    storage::write_bytes(&path, &bytes)?;
    if host.gateway.workbench.desktop.watching()
        && host.gateway.workbench.backend_has_source(source)
    {
        host.gateway
            .workbench
            .desktop
            .settings(host, source, &value);
    }
    host.changed();
    Ok(value)
}
