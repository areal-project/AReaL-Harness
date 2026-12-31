//! Local worktree setup is always isolated, even when the project normally
//! uses an unrestricted execution profile.
use super::*;
use std::{collections::BTreeMap, path::Path};

pub async fn run_worktree_script(
    root: &Path,
    process_id: &str,
    script: &str,
) -> Result<(Option<i32>, Vec<u8>)> {
    let invalid = |_: io::Error| {
        Error::new(
            ErrorCode::InvalidArgument,
            "worktree script path unavailable",
        )
    };
    if !root.is_absolute() || root.canonicalize().map_err(invalid)? != root || !root.is_dir() {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            "worktree identity changed",
        ));
    }
    let temp = tempfile::tempdir().map_err(invalid)?;
    let temp_root = temp.path().canonicalize().map_err(invalid)?;
    let path = temp_root.join("setup.sh");
    std::fs::write(&path, script).map_err(invalid)?;
    let roots = vec![root.into(), temp_root.clone()];
    let execution = Execution {
        process_id: process_id.into(),
        argv: vec!["/bin/sh".into(), path.display().to_string()],
        cwd: root.into(),
        env: BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin:/usr/sbin:/sbin".into()),
            ("TMPDIR".into(), temp_root.display().to_string()),
            ("HOME".into(), temp_root.display().to_string()),
            ("AREAL_WORKTREE_PATH".into(), root.display().to_string()),
        ]),
        read_roots: roots.clone(),
        write_roots: roots,
        read_only_paths: vec![],
        control_mask: Default::default(),
        scope_access: ScopeAccess::Restricted,
        trusted_executable: None,
        builtin_executables: vec![],
        toolchain_roots: vec![],
        tty: false,
        pipe_stdin: false,
        detach: false,
        network: areal_runtime_protocol::NetworkRequest::Deny,
    };
    let backend = NativeBackend::launch_with_profile(SandboxProfile::Native).await?;
    let mut events = backend.start(execution).await?;
    let mut tail = Vec::new();
    let mut exit = None;
    let result = tokio::time::timeout(Duration::from_secs(600), async {
        while let Some(event) = events.recv().await {
            match event {
                Event::Output(_, bytes) => {
                    tail.extend(bytes);
                    tail.drain(..tail.len().saturating_sub(16384));
                }
                Event::Failed { error, .. } => return Err(error),
                Event::Exited {
                    exit_code,
                    signal,
                    sandbox_denied,
                    ..
                } => {
                    exit = Some(if signal.is_none() && !sandbox_denied {
                        exit_code
                    } else {
                        None
                    })
                }
                Event::Closed => return exit.ok_or_else(|| cleanup_error("missing worktree exit")),
            }
        }
        Err(cleanup_error("worktree output interrupted"))
    })
    .await;
    drop(events);
    backend.shutdown().await?;
    match result {
        Ok(Ok(code)) => Ok((code, tail)),
        Ok(Err(e)) => Err(e),
        Err(_) => Ok((None, tail)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn worktree_setup_cannot_read_host_vault_projects_or_sibling() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let tree = home.join("worktrees/one");
        std::fs::create_dir_all(&tree).unwrap();
        for part in ["host", "projects", "vault", "worktrees/two"] {
            let dir = home.join(part);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("marker"), "private").unwrap();
        }
        let code = r#"for d in ../../host ../../projects ../../vault ../two; do
            if cat "$d/marker" 2>/dev/null || (echo changed > "$d/marker") 2>/dev/null; then exit 33; fi
        done
        echo available > "$TMPDIR/test" && cat "$TMPDIR/test" > ok"#;
        let (exit, tail) = run_worktree_script(&tree, "worktree-test", code)
            .await
            .unwrap();
        assert_eq!(exit, Some(0), "{tail:?}");
        assert_eq!(
            std::fs::read_to_string(tree.join("ok")).unwrap(),
            "available\n"
        );
    }
}
