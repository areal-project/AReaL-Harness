//! 可信启动器提供工作区与用户目录；发现结果不扩大 Runtime 的文件权限。
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};

pub const DEFAULT_SKILL_DIRECTORY: &str = ".agents/skills";
pub const SKILL_SEARCH_DIRECTORIES: [&str; 3] =
    [DEFAULT_SKILL_DIRECTORY, ".claude/skills", ".codex/skills"];

pub const MAX_REGISTERED_SKILLS: usize = 512;
pub const MAX_SKILL_DIRECTORY_ENTRIES: usize = 512;
pub const MAX_SKILL_TREE_DEPTH: usize = 64;
pub const MAX_SKILL_TREE_ENTRIES: usize = 8192;

#[derive(Debug, Serialize)]
pub struct DiscoveredSkill {
    pub id: String,
    pub revision: String,
    pub root: PathBuf,
    pub metadata: SkillMetadata,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SkillMetadata {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Default, Serialize)]
pub struct SkillDiscovery {
    pub skills: Vec<DiscoveredSkill>,
    pub warnings: Vec<String>,
}

/// 单次遍历并校验技能目录，Host 打包和自动发现共用这一安全边界。
/// 回调接收相对于技能根的路径、常规文件解析后的目标及元数据。目录深度和条目总数均有上限，避免
/// 自动发现被异常大的技能目录长期阻塞。
pub fn visit_skill_tree(
    source: &Path,
    mut visitor: impl FnMut(&Path, &Path, &fs::Metadata) -> Result<()>,
) -> Result<()> {
    let canonical = source.canonicalize()?;
    ensure!(
        canonical.is_dir(),
        "deployment skill root must be a directory"
    );
    let mut pending = vec![(canonical.clone(), 0usize)];
    let mut entries_seen = 0usize;
    while let Some((parent, depth)) = pending.pop() {
        ensure!(
            depth <= MAX_SKILL_TREE_DEPTH,
            "skill tree exceeds maximum depth of {MAX_SKILL_TREE_DEPTH}"
        );
        for entry in fs::read_dir(&parent)? {
            entries_seen += 1;
            ensure!(
                entries_seen <= MAX_SKILL_TREE_ENTRIES,
                "skill tree exceeds {MAX_SKILL_TREE_ENTRIES} entries"
            );
            let path = entry?.path();
            let metadata = fs::symlink_metadata(&path)?;
            let resolved = path
                .canonicalize()
                .map_err(|_| anyhow::anyhow!("skill reference escapes its root"))?;
            ensure!(
                resolved.starts_with(&canonical),
                "skill reference escapes its root"
            );
            if resolved.is_dir() {
                ensure!(
                    !metadata.file_type().is_symlink(),
                    "skill directory symlinks are unsupported"
                );
                pending.push((path, depth + 1));
            } else {
                ensure!(resolved.is_file(), "skill resources must be regular files");
                let relative = path
                    .strip_prefix(&canonical)
                    .context("skill path escaped its canonical root")?;
                visitor(relative, &resolved, &metadata)?;
            }
        }
    }
    Ok(())
}

/// 校验一个已发现的技能目录，保持与 Host 打包时的符号链接边界一致。
pub fn validate_skill_root(source: &Path) -> Result<()> {
    visit_skill_tree(source, |_, _, _| Ok(()))
}

/// 按目录名覆盖：项目优先于全局，同级 .agents 优先于 .claude，最后是 .codex。
/// 只解析安装器的目录链接，Skill 内部普通文件链接必须留在技能根目录内。
/// 单个 Skill 校验失败时返回告警，调用方负责展示；搜索目录本身的错误仍返回失败。
pub fn discover(workspace: Option<&Path>, homedir: Option<&Path>) -> Result<SkillDiscovery> {
    let workspace = workspace.map(Path::canonicalize).transpose()?;
    let mut roots = Vec::new();
    let mut allowed = Vec::new();
    if let Some(workspace) = &workspace {
        allowed.push(workspace.clone());
    }
    for base in [homedir, workspace.as_deref()].into_iter().flatten() {
        // agents > claude > codex；反向选取时保持项目目录优先于用户目录。
        for directory in SKILL_SEARCH_DIRECTORIES.into_iter().rev() {
            let path = base.join(directory);
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                result => {
                    result
                        .with_context(|| format!("inspect skills directory {}", path.display()))?;
                }
            }
            let root = path
                .canonicalize()
                .with_context(|| format!("resolve skills directory {}", path.display()))?;
            ensure!(
                root.is_dir(),
                "skills root is not a directory: {}",
                path.display()
            );
            if Some(base) == workspace.as_deref() {
                ensure!(
                    root.starts_with(base) || allowed.iter().any(|p| root.starts_with(p)),
                    "project skills directory escaped trusted roots: {}",
                    path.display()
                );
            } else {
                allowed.push(root.clone());
            }
            roots.push((root, Some(base) == workspace.as_deref()));
        }
    }
    let mut selected = BTreeMap::new();
    // 先选定最高优先级，避免低优先级副本的旧资源阻止项目覆盖。
    for (root, project) in roots.into_iter().rev() {
        let mut entries = fs::read_dir(&root)?
            .take(MAX_SKILL_DIRECTORY_ENTRIES + 1)
            .collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by_key(|e| e.file_name());
        ensure!(
            entries.len() <= MAX_SKILL_DIRECTORY_ENTRIES,
            "skills directory exceeds {MAX_SKILL_DIRECTORY_ENTRIES} raw entries: {}",
            root.display()
        );
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || selected.contains_key(&name) {
                continue;
            }
            let kind = entry.file_type()?;
            if !kind.is_dir() && !kind.is_symlink() {
                continue;
            }
            let path = entry.path();
            let target = (|| -> Result<Option<PathBuf>> {
                let target = path
                    .canonicalize()
                    .with_context(|| format!("resolve skill directory {}", path.display()))?;
                ensure!(
                    !project || allowed.iter().any(|p| target.starts_with(p)),
                    "skill directory escaped trusted roots: {}",
                    path.display()
                );
                if !target.is_dir() {
                    return Ok(None);
                }
                match fs::symlink_metadata(target.join("SKILL.md")) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    result => {
                        result?;
                    }
                }
                ensure!(
                    !name.is_empty()
                        && name.len() <= 128
                        && name
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric()
                                || matches!(c, b'-' | b'_' | b'.' | b':')),
                    "invalid skill directory name: {name}"
                );
                Ok(Some(target))
            })();
            if matches!(target, Ok(None)) {
                continue;
            }
            // 无效的高优先级目录也占据名称，避免意外启用被覆盖的全局副本。
            selected.insert(name, (path, target));
            ensure!(
                selected.len() <= MAX_REGISTERED_SKILLS,
                "discovered skills count {} exceeds limit {MAX_REGISTERED_SKILLS}",
                selected.len()
            );
        }
    }
    let mut discovery = SkillDiscovery::default();
    for (id, (path, target)) in selected {
        let loaded = target.and_then(|root| {
            let root = root.context("skill directory missing")?;
            validate_skill_root(&root)?;
            use rustix::fs::{Mode, OFlags, open};
            let directory = fs::File::from(open(
                &root,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?);
            let metadata = read_metadata(&directory, &id)
                .with_context(|| format!("read {}", root.join("SKILL.md").display()))?;
            // 版本只标识发现元信息；正文和附件读取当前文件，不作为内容快照。
            let revision = format!(
                "metadata-{:x}",
                Sha256::digest(serde_json::to_vec(&metadata)?)
            );
            Ok(DiscoveredSkill {
                id: id.clone(),
                revision,
                root,
                metadata,
            })
        });
        match loaded {
            Ok(skill) => discovery.skills.push(skill),
            Err(error) => discovery.warnings.push(format!(
                "skipping auto-discovered skill {id} ({}): {error:#}",
                path.display()
            )),
        }
    }
    Ok(discovery)
}

/// 从可信调用方已打开的 Skill 目录读取元信息，不定位用户目录或扫描附件。
pub fn read_metadata(directory: &fs::File, id: &str) -> Result<SkillMetadata> {
    use rustix::fs::{Mode, OFlags, openat};
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file = fs::File::from(openat(directory, "SKILL.md", flags, Mode::empty())?);
    ensure!(
        file.metadata()?.is_file(),
        "SKILL.md must be a regular file"
    );
    // 只解析有界文件头；不遍历附件，也不要求正文或整个目录符合内存快照预算。
    let mut reader = BufReader::new(file.take(32 * 1024 + 1));
    let mut header = String::new();
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut consumed = line.len();
    let mut metadata = if line.trim_end() == "---" {
        loop {
            line.clear();
            ensure!(
                reader.read_line(&mut line)? > 0,
                "unterminated skill frontmatter"
            );
            consumed += line.len();
            ensure!(consumed <= 32 * 1024, "skill frontmatter exceeds 32 KiB");
            if matches!(line.trim_end(), "---" | "...") {
                break;
            }
            header.push_str(&line);
        }
        if header.trim().is_empty() {
            SkillMetadata::default()
        } else {
            serde_yaml_ng::from_str::<SkillMetadata>(&header)
                .context("invalid skill frontmatter")?
        }
    } else {
        ensure!(consumed <= 32 * 1024, "skill metadata line exceeds 32 KiB");
        SkillMetadata {
            name: id.into(),
            description: line.trim().into(),
        }
    };
    if metadata.name.trim().is_empty() {
        metadata.name = id.into();
    }
    ensure!(metadata.name.len() <= 256, "skill name exceeds 256 bytes");
    // 超长描述保留前缀，不让展示元信息成为全局 Skill 的兼容性门槛。
    if metadata.description.len() > 4096 {
        let end = metadata.description.floor_char_boundary(4096);
        metadata.description.truncate(end);
    }
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn auto_discovered_skill_rejects_internal_symlink_escape() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let skill = root.path().join("skill");
        fs::create_dir(&skill).unwrap();
        fs::write(skill.join("SKILL.md"), "# test\n").unwrap();
        symlink(root.path().join("outside"), skill.join("config.json")).unwrap();
        let error = validate_skill_root(&skill).unwrap_err().to_string();
        assert!(
            error.contains("skill reference escapes its root"),
            "{error}"
        );
    }

    #[test]
    fn skill_tree_with_regular_nested_files_is_accepted() {
        let root = tempfile::tempdir().unwrap();
        let skill = root.path().join("skill");
        fs::create_dir_all(skill.join("docs")).unwrap();
        fs::write(skill.join("SKILL.md"), "# test\n").unwrap();
        fs::write(skill.join("docs/readme.md"), "ok\n").unwrap();
        validate_skill_root(&skill).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn discover_skips_invalid_auto_skill_without_failing_deployment() {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let skills = home.path().join(DEFAULT_SKILL_DIRECTORY);
        fs::create_dir_all(&skills).unwrap();
        let skill = skills.join("escaped");
        fs::create_dir(&skill).unwrap();
        fs::write(skill.join("SKILL.md"), "# escaped\n").unwrap();
        symlink(home.path().join("outside"), skill.join("tool.json")).unwrap();
        let found = discover(None, Some(home.path())).unwrap();
        assert!(found.skills.is_empty());
        assert!(
            found
                .warnings
                .iter()
                .any(|warning| warning.contains("escaped"))
        );
    }
}
