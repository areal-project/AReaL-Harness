//! Git operations on verified linked checkouts. The Host holds both workspace
//! claims and owns authorization, durable receipts and snapshot persistence.
use super::*;
use std::os::unix::fs::PermissionsExt;

const SNAPSHOT_LIMIT: usize = 2 * 1024 * 1024;

async fn oid(root: &Path, reference: &str) -> Result<String> {
    Ok(git(
        root,
        &["rev-parse", "--verify", "--end-of-options", reference],
        false,
    )
    .await?
    .trim()
    .to_owned())
}

async fn clean(root: &Path) -> Result<bool> {
    Ok(git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ],
        true,
    )
    .await?
    .is_empty())
}

#[derive(Clone, Copy, PartialEq)]
enum Target {
    Unchecked,
    Source,
    SelfBranch,
}

async fn landing_identity(root: &Path) -> Result<Vec<&'static str>> {
    // Probe in the same sanitized environment as merge and commit-tree.
    let mut resolved = true;
    for ident in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let mut probe = git_command(root, &["var", ident], &git_defaults());
        probe
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let status = tokio::time::timeout(Duration::from_secs(120), probe.status()).await??;
        match status.code() {
            Some(0) => (),
            Some(1 | 128) => resolved = false,
            _ => bail!("Git identity probe failed ({status})"),
        }
    }
    let mut args = Vec::new();
    if !resolved {
        for (key, fallback) in [
            ("user.name", "user.name=AReaL"),
            ("user.email", "user.email=areal@local"),
        ] {
            let value = git_with(root, &["config", "--get", key], &git_defaults(), true).await?;
            if value.trim().is_empty() {
                args.extend(["-c", fallback]);
            }
        }
    }
    Ok(args)
}

async fn check_target(root: &Path, tree: &Path, branch: &str) -> Result<(String, Target)> {
    ensure!(
        !branch.starts_with('-') && !branch.is_empty(),
        "invalid branch"
    );
    let reference = format!("refs/heads/{branch}");
    git(root, &["check-ref-format", &reference], false).await?;
    let mut target = Target::Unchecked;
    for wt in list(root).await? {
        if wt["branch"] == branch {
            let checkout = Path::new(text(&wt, "root")?);
            ensure!(target == Target::Unchecked, "multiple target checkouts");
            target = if checkout == tree {
                Target::SelfBranch
            } else if checkout == root {
                Target::Source
            } else {
                bail!("target checked out elsewhere")
            };
        }
    }
    Ok((reference, target))
}

async fn precheck(
    root: &Path,
    old: &str,
    head: &str,
    checked: bool,
) -> Result<Result<String, &'static str>> {
    let fixed = git_defaults();
    let (tree_oid, merged) = git_status(
        root,
        &["merge-tree", "--write-tree", old, head],
        &fixed,
        true,
    )
    .await?;
    if !merged {
        return Ok(Err("conflict"));
    }
    if checked && !clean(root).await? {
        return Ok(Err("target_dirty"));
    }
    let tree_oid = tree_oid.trim();
    ensure!(
        tree_oid.len() == old.len() && tree_oid.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid merge tree"
    );
    // read-tree's dry run skips ignored collisions on some Git versions.
    // Refuse incoming additions over local files before merge writes ORIG_HEAD.
    if checked {
        let additions = git(
            root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-renames",
                "--name-only",
                "--diff-filter=A",
                "-z",
                old,
                tree_oid,
                "--",
            ],
            false,
        )
        .await?;
        for added in additions.split_terminator('\0') {
            let mut path = root.to_path_buf();
            for component in Path::new(added).components() {
                ensure!(
                    matches!(component, Component::Normal(_)),
                    "invalid Git path"
                );
                path.push(component);
                match path.symlink_metadata() {
                    Ok(meta) if meta.is_dir() && path != root.join(added) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    _ => return Ok(Err("would_overwrite")),
                }
            }
        }
    }
    if checked
        && git(
            root,
            &["read-tree", "--dry-run", "-m", "-u", old, tree_oid],
            true,
        )
        .await
        .is_err()
    {
        return Ok(Err("would_overwrite"));
    }
    Ok(Ok(tree_oid.to_owned()))
}

async fn untracked(root: &Path, ignored: bool) -> Result<Vec<String>> {
    let mut args = vec!["ls-files", "--others", "-z"];
    if !ignored {
        args.push("--exclude-standard")
    }
    Ok(git(root, &args, false)
        .await?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect())
}

async fn patches(root: &Path, base: &str, head: &str) -> Result<[String; 3]> {
    async fn diff(root: &Path, mut args: Vec<&str>) -> Result<String> {
        args.extend([
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--binary",
            "--full-index",
            "--",
        ]);
        git(root, &args, true).await
    }
    Ok([
        diff(root, vec!["diff", base, head]).await?,
        diff(root, vec!["diff", "--cached", head]).await?,
        diff(root, vec!["diff"]).await?,
    ])
}

impl Engine {
    pub async fn worktree_branches(root: &Path) -> Result<(String, Vec<String>)> {
        let root = identity(root).await?.0;
        let branches = git(
            &root,
            &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
            false,
        )
        .await?;
        let mut branches: Vec<_> = branches.lines().map(str::to_owned).collect();
        let default = match git(&root, &["symbolic-ref", "-q", "--short", "HEAD"], false).await {
            Ok(active) => active.trim().to_owned(),
            Err(_) => {
                let remote = git(
                    &root,
                    &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
                    false,
                )
                .await
                .unwrap_or_default();
                let name = remote.trim().trim_start_matches("origin/");
                if branches.iter().any(|v| v == name) {
                    name.to_owned()
                } else if !name.is_empty() {
                    branches.push(remote.trim().into());
                    remote.trim().to_owned()
                } else {
                    branches
                        .iter()
                        .find(|b| matches!(b.as_str(), "main" | "master"))
                        .cloned()
                        .unwrap_or_else(|| "HEAD".into())
                }
            }
        };
        if !branches.contains(&default) {
            branches.push(default.clone())
        }
        Ok((default, branches))
    }

    pub async fn worktree_diff(
        source: &Path,
        v: &Value,
        target: Option<&str>,
        native: bool,
    ) -> Result<Value> {
        let (root, tree) = Self::inspect_worktree(source, v, true).await?;
        let head = oid(&tree, "HEAD").await?;
        let base = text(&v["record"], "base")?;
        let files = untracked(&tree, false).await?;
        let dirty = !clean(&tree).await?;
        let status = if let Some(branch) = target {
            match check_target(&root, &tree, branch).await {
                Ok((_, Target::SelfBranch)) => "self_branch",
                Ok((reference, target)) => match oid(&root, &reference).await {
                    Ok(old) => precheck(&root, &old, &head, target == Target::Source)
                        .await?
                        .err()
                        .unwrap_or("ready"),
                    Err(_) => "missing_target",
                },
                Err(_) => "checked_out_elsewhere",
            }
        } else {
            "unchecked"
        };
        // Relay clients get counts only. Paths and patch contents may contain secrets.
        let mut result = json!({"headCommit":head,"dirty":dirty,"precheck":status,
            "safeDiff":format!("{} untracked, {}",files.len(),if dirty{"uncommitted changes"}else{"clean"}),
            "patchBytes":null,"untracked":[]});
        if native {
            use base64::{Engine as _, engine::general_purpose::STANDARD};
            let parts = patches(&tree, base, &head).await?;
            let mut patch = parts.concat();
            for path in &files {
                if let Ok(Some((mode, data))) = read_file(&tree, path)
                    && let Ok(text) = String::from_utf8(data)
                    && !text.contains('\0')
                    && patch.len() + text.len() < SNAPSHOT_LIMIT
                {
                    patch.push_str(&format!("diff --git a/{path} b/{path}\nnew file mode {mode:o}\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n",text.lines().count()));
                    for line in text.lines() {
                        patch.push('+');
                        patch.push_str(line);
                        patch.push('\n');
                    }
                }
            }
            result["patchBytes"] = json!(STANDARD.encode(patch));
            result["untracked"] = json!(files);
        }
        Ok(result)
    }

    pub async fn land_worktree(
        source: &Path,
        v: &Value,
        expected: &str,
        branch: &str,
        push: bool,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<(&'static str, String)> {
        let (root, tree) = Self::inspect_worktree(source, v, true).await?;
        let (reference, target) = check_target(&root, &tree, branch).await?;
        ensure!(
            push || target != Target::SelfBranch,
            "cannot merge into own branch"
        );
        let checked = target == Target::Source;
        ensure!(clean(&tree).await?, "commit worktree changes first");
        ensure!(
            oid(&tree, "HEAD").await? == expected,
            "worktree head changed"
        );
        if push {
            // Never expose remote output (which can include credentials). Only a
            // normal Git exit settles this receipt, including a refused push.
            let mut command = git_command(
                &root,
                &[
                    "push",
                    "--no-verify",
                    "--no-recurse-submodules",
                    "origin",
                    &format!("{expected}:{reference}"),
                ],
                &git_defaults(),
            );
            command
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            authorize()?;
            let status = tokio::time::timeout(Duration::from_secs(120), command.status())
                .await
                .context("push timed out")??;
            return match status.code() {
                Some(0) => Ok(("pushed_branch", expected.into())),
                Some(_) => Ok(("push_rejected", String::new())),
                None => bail!("push outcome unconfirmed"),
            };
        }
        let old = oid(&root, &reference).await?;
        let tree_oid = match precheck(&root, &old, expected, checked).await? {
            Ok(tree) => tree,
            Err(status) => return Ok((status, String::new())),
        };
        let ancestor = async |a: &str, b: &str| -> Result<bool> {
            Ok(git_status(
                &root,
                &["merge-base", "--is-ancestor", a, b],
                &git_defaults(),
                true,
            )
            .await?
            .1)
        };
        let fast_forward = ancestor(&old, expected).await?;
        let already_merged = !fast_forward && ancestor(expected, &old).await?;
        let mut args = if fast_forward || already_merged {
            Vec::new()
        } else {
            landing_identity(&root).await?
        };
        if checked {
            ensure!(
                !git_status(
                    &root,
                    &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"],
                    &git_defaults(),
                    true
                )
                .await?
                .1,
                "merge in progress"
            );
        }
        ensure!(
            check_target(&root, &tree, branch).await?.1 == target
                && oid(&root, &reference).await? == old
                && oid(&tree, "HEAD").await? == expected,
            "checkout changed"
        );
        authorize()?;
        if already_merged {
            return Ok(("merged_local", old));
        }
        let message = format!(
            "Merge worktree {} into {branch}",
            text(&v["record"], "branch")?
        );
        let landed = if checked {
            args.extend(["merge", "--no-overwrite-ignore", "--no-edit"]);
            if fast_forward {
                args.push("--ff-only");
            } else {
                args.extend(["--no-ff", "-m", &message]);
            }
            args.push(expected);
            if let Err(error) = git(&root, &args, true).await {
                // Abort only our own unfinished merge, never an unrelated operation.
                if oid(&root, "MERGE_HEAD").await.as_deref().ok() == Some(expected)
                    && oid(&root, "HEAD").await? == old
                    && check_target(&root, &tree, branch).await?.1 == target
                {
                    git(&root, &["merge", "--abort"], true)
                        .await
                        .context("merge abort unconfirmed")?;
                }
                return Err(error.context("merge outcome unconfirmed"));
            }
            let commit = oid(&root, &reference).await?;
            ensure!(
                oid(&root, &format!("{commit}^{{tree}}")).await? == tree_oid,
                "unexpected merged tree"
            );
            commit
        } else {
            let commit = if fast_forward {
                expected.to_owned()
            } else {
                args.extend([
                    "commit-tree",
                    &tree_oid,
                    "-p",
                    &old,
                    "-p",
                    expected,
                    "-m",
                    &message,
                ]);
                let commit = git(&root, &args, false).await?;
                ensure!(
                    check_target(&root, &tree, branch).await?.1 == target,
                    "checkout changed"
                );
                authorize()?;
                commit.trim().to_owned()
            };
            git(
                &root,
                &["update-ref", "--no-deref", &reference, &commit, &old],
                false,
            )
            .await
            .context("ref outcome unconfirmed")?;
            commit
        };
        Ok(("merged_local", landed))
    }

    /// Each line of JSON metadata precedes exactly `size` raw bytes. Keep
    /// committed/index/unstaged patches separate so a staged edit followed by
    /// an undo in the working tree is still recoverable.
    pub async fn worktree_snapshot(
        source: &Path,
        v: &Value,
    ) -> Result<(String, Vec<u8>, Vec<String>)> {
        let (_, tree) = Self::inspect_worktree(source, v, true).await?;
        let head = oid(&tree, "HEAD").await?;
        let base = text(&v["record"], "base")?;
        let mut bytes = Vec::new();
        let mut blocked = BTreeSet::new();
        for entry in git(&tree, &["ls-files", "--stage", "-z"], false)
            .await?
            .split_terminator('\0')
        {
            let (mode, path) = entry.split_once('\t').context("invalid index")?;
            if mode.starts_with("160000 ") || !mode.ends_with(" 0") {
                blocked.insert(path.to_owned());
            }
        }
        let mut paths: BTreeSet<_> = untracked(&tree, false).await?.into_iter().collect();
        for item in v["copiedFiles"].as_array().into_iter().flatten() {
            let path = text(item, "path")?.to_owned();
            match include::changed(&tree, item) {
                Ok(true) => {
                    paths.insert(path);
                }
                Ok(false) => (),
                Err(_) => {
                    blocked.insert(path);
                }
            }
        }
        let tracked = git(
            &tree,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--name-only",
                "-z",
                "HEAD",
                "--",
            ],
            true,
        )
        .await?;
        paths.extend(tracked.split_terminator('\0').map(str::to_owned));
        match patches(&tree, base, &head).await {
            Ok(parts) => {
                for (label, part) in ["committed", "index", "unstaged"].into_iter().zip(parts) {
                    if !part.is_empty()
                        && (part.contains("\nGIT binary patch\n")
                            || !append(&mut bytes, json!({"patch":label}), part.as_bytes()))
                    {
                        let names = git(
                            &tree,
                            &[
                                "diff",
                                "--name-only",
                                "-z",
                                "--no-ext-diff",
                                base,
                                &head,
                                "--",
                            ],
                            false,
                        )
                        .await?;
                        blocked.extend(names.split_terminator('\0').map(str::to_owned));
                        blocked.extend(tracked.split_terminator('\0').map(str::to_owned));
                        let staged = git(
                            &tree,
                            &[
                                "diff",
                                "--cached",
                                "--name-only",
                                "-z",
                                "--no-ext-diff",
                                "--",
                            ],
                            false,
                        )
                        .await?;
                        blocked.extend(staged.split_terminator('\0').map(str::to_owned));
                        if blocked.is_empty() {
                            blocked.insert(label.into());
                        }
                    }
                }
            }
            Err(_) => {
                blocked.insert("Git patch".into());
            }
        }
        for path in paths {
            match read_file(&tree, &path) {
                Ok(Some((mode, data)))
                    if !data.contains(&0)
                        && append(&mut bytes, json!({"path":path,"mode":mode}), &data) => {}
                Ok(None) if tracked.split_terminator('\0').any(|x| x == path) => (),
                _ => {
                    blocked.insert(path);
                }
            }
        }
        Ok((head, bytes, blocked.into_iter().collect()))
    }

    pub async fn discard_worktree(
        source: &Path,
        v: &Value,
        head: &str,
        saved: &[u8],
        permanent: bool,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<()> {
        let (root, tree) = Self::inspect_worktree(source, v, true).await?;
        let (current, bytes, blocked) = Self::worktree_snapshot(source, v).await?;
        ensure!(
            current == head && (permanent || (blocked.is_empty() && bytes == saved)),
            "worktree changed since snapshot"
        );
        authorize()?;
        git(
            &root,
            &[
                "worktree",
                "remove",
                "--force",
                tree.to_str().context("invalid worktree")?,
            ],
            false,
        )
        .await?;
        ensure!(
            Self::worktree_gone(&v["record"]).await?,
            "removal unconfirmed"
        );
        Ok(())
    }
}

fn append(out: &mut Vec<u8>, mut header: Value, raw: &[u8]) -> bool {
    header["size"] = json!(raw.len());
    let line = format!("{header}\n");
    if out.len() + line.len() + raw.len() > SNAPSHOT_LIMIT {
        return false;
    }
    out.extend(line.as_bytes());
    out.extend(raw);
    true
}

fn read_file(root: &Path, path: &str) -> Result<Option<(u32, Vec<u8>)>> {
    ensure!(
        Path::new(path)
            .components()
            .all(|p| matches!(p, Component::Normal(_))),
        "unsafe path"
    );
    let target = root.join(path);
    parents(target.parent().context("missing parent")?, false)?;
    let meta = match target.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        meta.is_file() && meta.len() <= SNAPSHOT_LIMIT as u64,
        "unsupported file"
    );
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(target)?;
    let mut data = Vec::new();
    file.take(SNAPSHOT_LIMIT as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() as u64 == meta.len(), "file changed");
    Ok(Some((meta.permissions().mode() & 0o7777, data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, Value) {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let root = dir.join("source");
        super::super::tests::repository(&root).await;
        git(&root, &["branch", "-M", "main"], false).await.unwrap();
        let p = json!({"projectId":"project","requestId":uuid::Uuid::new_v4().to_string(),"worktreeRoot":dir.join("trees")});
        let v = Engine::create_worktree(&root, &p, &dir.join("state"))
            .await
            .unwrap();
        let tree = PathBuf::from(text(&v["record"], "directory").unwrap());
        (temp, root, tree, v)
    }
    async fn commit(root: &Path, s: &str) -> Result<String> {
        std::fs::write(root.join("tracked"), s)?;
        git(root, &["commit", "-qam", "update"], false).await?;
        oid(root, "HEAD").await
    }
    #[tokio::test]
    async fn non_ff_landing_skips_signing_and_only_fills_missing_identity() -> Result<()> {
        for (unset, identity) in [
            (&[][..], "Fixture <fixture@example.test>"),
            (&["user.email"][..], "Fixture <areal@local>"),
            (&["user.name", "user.email"][..], "AReaL <areal@local>"),
        ] {
            let (_temp, root, tree, v) = fixture().await;
            let head = commit(&tree, "worker").await?;
            git(&root, &["commit", "--allow-empty", "-qm", "target"], false).await?;
            let old = oid(&root, "HEAD").await?;
            git(&root, &["branch", "side"], false).await?;
            for key in unset {
                git(&root, &["config", "--unset", key], false).await?;
            }
            git(&root, &["config", "user.useConfigOnly", "true"], false).await?;
            git(&root, &["config", "commit.gpgsign", "true"], false).await?;
            git(&root, &["config", "gpg.program", "/bin/false"], false).await?;
            for target in ["side", "main"] {
                let (status, merged) =
                    Engine::land_worktree(&root, &v, &head, target, false, || Ok(())).await?;
                assert_eq!(status, "merged_local");
                assert_eq!(oid(&root, target).await?, merged);
                let info = git(
                    &root,
                    &["show", "-s", "--format=%P%n%an <%ae>%n%cn <%ce>", target],
                    false,
                )
                .await?;
                assert_eq!(info.trim(), format!("{old} {head}\n{identity}\n{identity}"));
            }
            assert!(clean(&root).await?);
        }
        Ok(())
    }

    #[tokio::test]
    async fn parallel_worktrees_land_sequentially_on_main_and_unchecked_branch() -> Result<()> {
        let (temp, root, first, v) = fixture().await;
        let dir = temp.path().canonicalize()?;
        let second = Engine::create_worktree(&root, &json!({"projectId":"project","requestId":uuid::Uuid::new_v4().to_string(),"worktreeRoot":dir.join("trees")}), &dir.join("state")).await?;
        let tree = Path::new(text(&second["record"], "directory")?);
        let one = commit(&first, "one").await?;
        std::fs::write(tree.join("second"), "two")?;
        git(tree, &["add", "second"], false).await?;
        git(tree, &["commit", "-qm", "second"], false).await?;
        let two = oid(tree, "HEAD").await?;
        git(&root, &["branch", "side"], false).await?;
        for target in ["side", "main"] {
            assert_eq!(
                Engine::land_worktree(&root, &v, &one, target, false, || Ok(())).await?,
                ("merged_local", one.clone())
            );
            assert_eq!(
                Engine::worktree_diff(&root, &second, Some(target), true).await?["precheck"],
                "ready"
            );
            let (status, merged) =
                Engine::land_worktree(&root, &second, &two, target, false, || Ok(())).await?;
            assert_eq!(status, "merged_local");
            assert_eq!(oid(&root, target).await?, merged);
            assert_eq!(oid(&root, &format!("{target}^1")).await?, one);
            assert_eq!(oid(&root, &format!("{target}^2")).await?, two);
        }
        assert_eq!(std::fs::read_to_string(root.join("tracked"))?, "one");
        assert_eq!(std::fs::read_to_string(root.join("second"))?, "two");
        assert!(clean(&root).await?);
        Ok(())
    }
    #[tokio::test]
    async fn conflict_and_third_checkout_do_not_move_refs() -> Result<()> {
        let (temp, root, tree, v) = fixture().await;
        let head = commit(&tree, "ours").await?;
        let old = commit(&root, "theirs").await?;
        assert_eq!(
            Engine::land_worktree(&root, &v, &head, "main", false, || Ok(()))
                .await?
                .0,
            "conflict"
        );
        assert_eq!(oid(&root, "HEAD").await?, old);
        git(
            &root,
            &[
                "worktree",
                "add",
                "-b",
                "other",
                temp.path().join("other").to_str().unwrap(),
            ],
            false,
        )
        .await?;
        assert!(
            Engine::land_worktree(&root, &v, &head, "other", true, || Ok(()))
                .await
                .is_err()
        );
        assert!(
            Engine::land_worktree(&root, &v, &head, "other", false, || Ok(()))
                .await
                .is_err()
        );
        Ok(())
    }
    #[tokio::test]
    async fn checked_and_unchecked_fast_forwards_recheck_authority() -> Result<()> {
        let (_temp, root, tree, v) = fixture().await;
        git(&root, &["branch", "side"], false).await?;
        let head = commit(&tree, "ours").await?;
        assert!(
            Engine::land_worktree(&root, &v, &head, "main", false, || bail!("revoked"))
                .await
                .is_err()
        );
        for branch in ["side", "main"] {
            assert_eq!(
                Engine::land_worktree(&root, &v, &head, branch, false, || Ok(()))
                    .await?
                    .0,
                "merged_local"
            );
            assert_eq!(oid(&root, branch).await?, head);
        }
        assert_eq!(std::fs::read_to_string(root.join("tracked"))?, "ours");
        Ok(())
    }
    #[tokio::test]
    async fn own_branch_push_settles_rejection_and_allows_retry() -> Result<()> {
        let (temp, root, tree, v) = fixture().await;
        let head = commit(&tree, "push").await?;
        let branch = text(&v["record"], "branch")?;
        assert!(branch.starts_with("wt-"));
        let diff = Engine::worktree_diff(&root, &v, Some(branch), true).await?;
        assert_eq!(diff["precheck"], "self_branch");
        assert!(
            Engine::land_worktree(&root, &v, &head, branch, false, || Ok(()))
                .await
                .is_err()
        );
        assert_eq!(
            Engine::land_worktree(&root, &v, &head, branch, true, || Ok(()))
                .await?
                .0,
            "push_rejected"
        );
        let remote = temp.path().join("origin.git");
        let path = remote.to_str().unwrap();
        git(&root, &["init", "--bare", path], false).await?;
        git(&root, &["remote", "add", "origin", path], false).await?;
        assert_eq!(
            Engine::land_worktree(&root, &v, &head, branch, true, || Ok(()))
                .await?
                .0,
            "pushed_branch"
        );
        assert_eq!(oid(&remote, &format!("refs/heads/{branch}")).await?, head);
        Ok(())
    }

    #[tokio::test]
    async fn push_exact_head_does_not_advance_local_target() -> Result<()> {
        let (temp, root, tree, v) = fixture().await;
        let remote = temp.path().join("origin.git");
        let path = remote.to_str().unwrap();
        git(&root, &["init", "--bare", path], false).await?;
        git(&root, &["remote", "add", "origin", path], false).await?;
        let old = oid(&root, "HEAD").await?;
        let head = commit(&tree, "push").await?;
        assert_eq!(
            Engine::land_worktree(&root, &v, &head, "main", true, || Ok(()))
                .await?
                .0,
            "pushed_branch"
        );
        assert_eq!(oid(&remote, "refs/heads/main").await?, head);
        assert_eq!(oid(&root, "HEAD").await?, old);
        Ok(())
    }

    #[tokio::test]
    async fn dirty_and_ignored_collisions_preserve_contents_index_and_ref() -> Result<()> {
        let (_temp, root, tree, v) = fixture().await;
        let old = oid(&root, "HEAD").await?;
        let index = git(&root, &["ls-files", "-s"], false).await?;
        std::fs::write(tree.join("collision"), "incoming")?;
        git(&tree, &["add", "-f", "collision"], false).await?;
        let head = commit(&tree, "updated").await?;
        std::fs::write(root.join("collision"), "local")?;
        for ignored in [false, true] {
            if ignored {
                std::fs::write(root.join(".git/info/exclude"), "/collision\n")?;
                assert!(clean(&root).await?);
            }
            let status = Engine::land_worktree(&root, &v, &head, "main", false, || Ok(()))
                .await?
                .0;
            assert_eq!(
                status,
                if ignored {
                    "would_overwrite"
                } else {
                    "target_dirty"
                }
            );
            assert_eq!(std::fs::read_to_string(root.join("collision"))?, "local");
            assert_eq!(oid(&root, "HEAD").await?, old);
            assert_eq!(git(&root, &["ls-files", "-s"], false).await?, index);
        }
        Ok(())
    }

    #[tokio::test]
    async fn snapshot_preserves_layers_and_refuses_oversize_or_changed_files() -> Result<()> {
        let (_temp, root, tree, v) = fixture().await;
        let head = commit(&tree, "committed change").await?;
        std::fs::write(tree.join("tracked"), "staged change")?;
        git(&tree, &["add", "tracked"], false).await?;
        std::fs::write(tree.join("tracked"), "unstaged change")?;
        std::fs::write(tree.join("other"), "unsaved")?;
        let (_, bytes, blocked) = Engine::worktree_snapshot(&root, &v).await?;
        assert!(blocked.is_empty());
        for marker in [
            "committed change",
            "staged change",
            "unstaged change",
            "unsaved",
        ] {
            assert!(String::from_utf8_lossy(&bytes).contains(marker));
        }
        let remote = Engine::worktree_diff(&root, &v, None, false).await?;
        assert!(remote["patchBytes"].is_null() && remote["untracked"] == json!([]));
        std::fs::write(tree.join("other"), vec![b'a'; SNAPSHOT_LIMIT + 1])?;
        let (_, subset, blocked) = Engine::worktree_snapshot(&root, &v).await?;
        assert_eq!(blocked, ["other"]);
        assert!(String::from_utf8_lossy(&subset).contains("unstaged change"));
        assert!(
            Engine::discard_worktree(&root, &v, &head, &bytes, false, || Ok(()))
                .await
                .is_err()
        );
        assert!(tree.exists());
        assert_eq!(oid(&tree, "HEAD").await?, head);
        Ok(())
    }
}
