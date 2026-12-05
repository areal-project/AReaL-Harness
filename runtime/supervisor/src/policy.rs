use areal_runtime_protocol::{Error, ErrorCode, LimitRequest, Limits, Result};
use std::path::{Path, PathBuf};

pub(crate) struct Workspace {
    pub root: PathBuf,
    pub full_access: bool,
    identity: Directory,
    scratch: Option<(PathBuf, Directory)>,
}

/// 拒绝已观察到的目录替换。OS 路径权限另由执行后端强制执行；这里不承诺目录对象隔离。
pub(crate) struct Directory {
    path: PathBuf,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}
impl Directory {
    pub fn bind(path: &Path) -> Result<Self> {
        let canonical = path
            .canonicalize()
            .map_err(|_| denied("authorization directory is missing"))?;
        if canonical != path {
            return Err(denied("authorization directory was redirected"));
        }
        let metadata = std::fs::symlink_metadata(path)
            .map_err(|_| denied("authorization directory is missing"))?;
        if !metadata.is_dir() {
            return Err(denied("authorization root is no longer a directory"));
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            path: path.into(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        })
    }
    pub fn validate(&self) -> Result<()> {
        let current = Self::bind(&self.path)?;
        #[cfg(unix)]
        if current.device != self.device || current.inode != self.inode {
            return Err(denied(
                "authorization directory identity changed; create a new scope",
            ));
        }
        #[cfg(not(unix))]
        let _ = current;
        Ok(())
    }
}
impl Workspace {
    pub fn new(root: &Path) -> Result<Self> {
        let root = root
            .canonicalize()
            .map_err(|_| invalid("workspace must exist"))?;
        if !root.is_dir() {
            return Err(invalid("workspace must be a directory"));
        }
        let identity = Directory::bind(&root)?;
        Ok(Self {
            root,
            full_access: false,
            identity,
            scratch: None,
        })
    }
    pub fn set_scratch(&mut self, path: &Path) -> Result<()> {
        let root = path
            .canonicalize()
            .map_err(|_| invalid("scratch must exist"))?;
        if root.starts_with(&self.root) || self.root.starts_with(&root) {
            return Err(invalid(
                "scratch and workspace must be disjoint directories",
            ));
        }
        let identity = Directory::bind(&root)?;
        self.scratch = Some((root, identity));
        Ok(())
    }
    pub fn scratch_root(&self) -> Option<&PathBuf> {
        self.scratch.as_ref().map(|(root, _)| root)
    }
    pub fn validate(&self) -> Result<()> {
        self.identity.validate()?;
        if let Some((_, identity)) = &self.scratch {
            identity.validate()?;
        }
        Ok(())
    }
    pub fn resolve(&self, uri: &str) -> Result<PathBuf> {
        let (root, relative) = self.relative(uri)?;
        let path = root.join(relative).canonicalize().map_err(|error| {
            // URI 可能是 Core 从用户的目录别名解析出的宿主路径；审批前的回执不能回显它。
            match error.kind() {
                std::io::ErrorKind::NotFound => {
                    Error::new(ErrorCode::NotFound, "workspace directory not found; use an existing parent directory when creating or checking a child path")
                }
                std::io::ErrorKind::NotADirectory => Error::new(ErrorCode::NotFound, "a parent component is not a directory"),
                std::io::ErrorKind::PermissionDenied => denied("workspace path access denied"),
                _ => invalid("cannot resolve workspace directory; check that the path is accessible"),
            }
        })?;
        if !path.starts_with(root) {
            return Err(denied("resolved path escapes the configured workspace"));
        }
        if !path.is_dir() {
            return Err(invalid("scope roots and cwd must be directories"));
        }
        Ok(path)
    }
    pub fn file_path(&self, uri: &str) -> Result<PathBuf> {
        let (root, relative) = self.relative(uri)?;
        Ok(root.join(relative))
    }
    fn relative<'a>(&self, uri: &'a str) -> Result<(&Path, &'a Path)> {
        let (root, namespace): (&Path, &str) =
            if uri == "workspace://scratch" || uri.starts_with("workspace://scratch/") {
                (
                    self.scratch_root()
                        .ok_or_else(|| denied("scratch is not configured"))?,
                    "workspace://scratch",
                )
            } else if self.full_access
                && (uri == "workspace://host" || uri.starts_with("workspace://host/"))
            {
                (Path::new("/"), "workspace://host")
            } else {
                (&self.root, "workspace://repo")
            };
        let suffix = uri
            .strip_prefix(namespace)
            .filter(|s| s.is_empty() || s.starts_with('/'))
            .ok_or_else(|| invalid("expected workspace://repo[/path]"))?;
        let relative = areal_runtime_protocol::workspace_relative_path(suffix)?;
        Ok((root, relative))
    }
    pub fn uri(&self, path: &Path) -> String {
        if let Some(root) = self.scratch_root()
            && let Ok(relative) = path.strip_prefix(root)
        {
            return if relative.as_os_str().is_empty() {
                "workspace://scratch".into()
            } else {
                format!("workspace://scratch/{}", relative.display())
            };
        }
        if self.full_access && !path.starts_with(&self.root) {
            return if path == Path::new("/") {
                "workspace://host".into()
            } else {
                format!("workspace://host{}", path.display())
            };
        }
        let relative = path
            .strip_prefix(&self.root)
            .expect("validated workspace path");
        if relative.as_os_str().is_empty() {
            "workspace://repo".into()
        } else {
            format!("workspace://repo/{}", relative.display())
        }
    }
    pub fn roots(
        &self,
        field: &str,
        requested: &Option<Vec<String>>,
        parent: &[PathBuf],
    ) -> Result<Vec<PathBuf>> {
        let Some(requested) = requested else {
            return Ok(parent.to_vec());
        };
        if requested.len() > 16 {
            return Err(invalid("at most 16 permission roots"));
        }
        let mut roots = Vec::new();
        for (index, uri) in requested.iter().enumerate() {
            let path = self
                .resolve(uri)
                .and_then(|path| {
                    if within(&path, parent) {
                        Ok(path)
                    } else {
                        Err(denied("child permissions exceed parent permissions"))
                    }
                })
                .map_err(|mut error| {
                    // 索引只对应当前 Runtime 请求；调用方可定位自己的输入，而不必接收解析后的宿主路径。
                    let details = error.details.get_or_insert_with(|| serde_json::json!({}));
                    details["reason"] = serde_json::json!("PERMISSION_ROOT");
                    details["rootField"] = serde_json::json!(field);
                    details["rootIndex"] = serde_json::json!(index);
                    details["permissionRoot"] = serde_json::json!({"field":field,"index":index});
                    error
                })?;
            if !roots.contains(&path) {
                roots.push(path);
            }
        }
        roots.sort();
        Ok(roots)
    }
}
pub(crate) fn within(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}
pub(crate) fn narrow(parent: &Limits, request: &LimitRequest) -> Result<Limits> {
    let limits = Limits {
        wall_time_ms: request.wall_time_ms.unwrap_or(parent.wall_time_ms),
        output_bytes: request.output_bytes.unwrap_or(parent.output_bytes),
        max_processes: request.max_processes.unwrap_or(parent.max_processes),
    };
    if limits.wall_time_ms == 0
        || limits.wall_time_ms > parent.wall_time_ms
        || limits.output_bytes > parent.output_bytes
        || limits.max_processes > parent.max_processes
    {
        return Err(denied(
            "limits may only narrow the parent limits; wallTimeMs must be positive",
        ));
    }
    Ok(limits)
}
pub(crate) fn invalid(message: &str) -> Error {
    Error::new(ErrorCode::InvalidArgument, message)
}
pub(crate) fn denied(message: &str) -> Error {
    Error::new(ErrorCode::PermissionDenied, message)
}

#[cfg(test)]
mod scratch_tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn literal_names_preserve_namespace_and_permission_roots() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        let outside = temp.path().join("中文 空格(v2)#1?%done");
        std::fs::create_dir(&repo).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let outside = outside.canonicalize().unwrap();
        let host_uri = format!("workspace://host{}", outside.display());
        let mut workspace = Workspace::new(&repo).unwrap();
        assert!(workspace.resolve(&host_uri).is_err());
        workspace.full_access = true;
        assert_eq!(workspace.resolve(&host_uri).unwrap(), outside);
        assert_eq!(workspace.uri(&outside), host_uri);
        assert_eq!(
            workspace
                .roots(
                    "readRoots",
                    &Some(vec![host_uri.clone()]),
                    &[PathBuf::from("/")]
                )
                .unwrap(),
            vec![outside.clone()]
        );
        assert!(
            workspace
                .roots(
                    "readRoots",
                    &Some(vec![host_uri]),
                    &[workspace.root.clone()]
                )
                .is_err()
        );
        for uri in [
            "workspace://repo-other/file",
            "workspace://host-other/file",
            "workspace://unknown/file",
            "workspace://repo/../outside",
            "workspace://host/tmp/../outside",
            "workspace://repo/a\0b",
        ] {
            assert!(workspace.file_path(uri).is_err(), "{uri:?}");
        }
        assert_eq!(
            workspace
                .file_path("workspace://repo/%2e%2e/marker")
                .unwrap(),
            workspace.root.join("%2e%2e/marker")
        );
    }

    #[test]
    fn scratch_is_explicit_disjoint_and_rejects_traversal() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        let scratch = temp.path().join("scratch");
        std::fs::create_dir(&repo).unwrap();
        std::fs::create_dir(&scratch).unwrap();
        let mut w = Workspace::new(&repo).unwrap();
        assert!(w.resolve("workspace://scratch").is_err());
        assert!(w.set_scratch(temp.path()).is_err());
        assert!(w.set_scratch(&repo).is_err());
        w.set_scratch(&scratch).unwrap();
        std::fs::write(scratch.join("log.txt"), "fixture").unwrap();
        assert_eq!(
            w.file_path("workspace://scratch/log.txt").unwrap(),
            scratch.canonicalize().unwrap().join("log.txt")
        );
        assert!(w.resolve("workspace://scratch/../repo/file").is_err());
        assert_eq!(
            w.uri(&scratch.canonicalize().unwrap()),
            "workspace://scratch"
        );
        let old = temp.path().join("old-scratch");
        std::fs::rename(&scratch, &old).unwrap();
        std::fs::create_dir(&scratch).unwrap();
        assert!(w.validate().is_err());
    }

    #[test]
    fn invalid_permission_roots_report_position_without_exposing_paths() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("private-repo");
        std::fs::create_dir(&repo).unwrap();
        std::fs::write(repo.join("private-file.txt"), "fixture").unwrap();
        let mut w = Workspace::new(&repo).unwrap();
        w.full_access = true;

        let root_uri = if cfg!(unix) {
            format!("workspace://host{}", w.root.display())
        } else {
            "workspace://repo".to_owned()
        };
        let parent_hint = "existing parent directory";
        for (field, uri, code, hint) in [
            (
                "readRoots",
                format!("{root_uri}/private-missing"),
                ErrorCode::NotFound,
                parent_hint,
            ),
            (
                "writeRoots",
                "workspace://repo/private-file.txt".to_owned(),
                ErrorCode::InvalidArgument,
                "must be directories",
            ),
            #[cfg(unix)]
            (
                "readRoots",
                format!("{root_uri}/private-file.txt/child"),
                ErrorCode::NotFound,
                "a parent component is not a directory",
            ),
        ] {
            let error = w
                .roots(
                    field,
                    &Some(vec!["workspace://repo".into(), uri]),
                    std::slice::from_ref(&w.root),
                )
                .unwrap_err();
            assert_eq!(error.code, code);
            assert_eq!(
                error.details.as_ref().unwrap()["permissionRoot"],
                serde_json::json!({"field":field,"index":1})
            );
            assert!(error.message.contains(hint), "{error}");
            assert_eq!(error.message.contains(parent_hint), hint == parent_hint);
            let public_error = serde_json::to_string(&error).unwrap();
            assert!(!public_error.contains("workspace://"), "{error}");
            assert!(!public_error.contains("private-"), "{error}");
        }
    }
}
