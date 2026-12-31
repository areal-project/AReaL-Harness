use super::*;
use std::fs;

#[tokio::test]
async fn copy_checked_on_both_ends_and_preserve_unique_changes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path().canonicalize()?;
    let root = dir.join("source");
    tests::repository(&root).await;
    fs::write(root.join(".gitignore"), "local/\n*.key\ntarget/\n.env\n")?;
    git(&root, &["add", ".gitignore"], false).await?;
    git(&root, &["commit", "-qm", "ignore"], false).await?;
    git(&root, &["branch", "wt"], false).await?;
    fs::create_dir(root.join("local"))?;
    fs::write(root.join(".worktreeinclude"), "*\n!local/excluded\n")?;
    fs::write(root.join("local/excluded"), "no")?;
    fs::write(root.join("local/shared"), "no")?;
    fs::hard_link(root.join("local/shared"), root.join("alias"))?;
    fs::write(root.join("secret.key"), "no")?;
    fs::write(root.join(".env"), "abc")?;
    std::os::unix::fs::symlink(root.join(".env"), root.join("local/link"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let state = dir.join("state");
    let value = Engine::create_worktree(
        &root,
        &json!({"projectId":"p","requestId":id,"worktreeRoot":dir.join("trees")}),
        &state,
    )
    .await?;
    assert_eq!(value["state"], "created", "{value}");
    assert_eq!(value["record"]["copied"], json!([".env"]));
    assert_eq!(
        value["copiedFiles"],
        json!([{"path":".env","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}])
    );
    let branch = text(&value["record"], "branch")?;
    assert!(branch.starts_with("wt-") && branch.len() == 15);
    let target = PathBuf::from(text(&value["record"], "directory")?);
    let remove = json!({"worktreeRequestId":id,"requestId":uuid::Uuid::new_v4().to_string(),"automatic":true});
    fs::write(target.join(".env"), "xyz")?;
    assert!(
        Engine::remove_worktree(&root, &remove, &state)
            .await
            .is_err()
    );
    assert_eq!(fs::read(target.join(".env"))?, b"xyz");
    fs::write(target.join(".env"), "abc")?;
    fs::create_dir(target.join("target"))?;
    fs::write(target.join("target/cache"), "regenerated")?;
    fs::write(target.join("tracked"), "new commit")?;
    git(&target, &["commit", "-qam", "keep me"], false).await?;
    let (_, head) = Engine::worktree_source(&target).await?;
    assert_eq!(
        Engine::remove_worktree(&root, &remove, &state).await?["deleted"],
        true
    );
    assert!(!target.exists());
    let base = text(&value, "baseRef")?;
    assert!(
        Engine::remove_merged_worktree_branch(&value["record"], base, &head)
            .await
            .is_err()
    );
    assert_eq!(
        git(&root, &["rev-parse", branch], false).await?.trim(),
        head
    );
    git(&root, &["merge", "--ff-only", branch], false).await?;
    Engine::remove_merged_worktree_branch(&value["record"], base, &head).await?;
    assert!(
        git(
            &root,
            &["show-ref", "--verify", &format!("refs/heads/{branch}")],
            false
        )
        .await
        .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn target_tracked_missing_and_symlink_parent_are_never_written() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path().canonicalize()?;
    let src = dir.join("src");
    let dst = dir.join("dst");
    for root in [&src, &dst] {
        tests::repository(root).await;
        fs::write(root.join(".gitignore"), "local/\ntracked\n")?;
    }
    fs::remove_file(dst.join("tracked"))?;
    git(&src, &["rm", "--cached", "tracked"], false).await?;
    fs::create_dir(src.join("local"))?;
    fs::write(src.join("local/a"), "private")?;
    std::os::unix::fs::symlink(&dir, dst.join("local"))?;
    fs::write(src.join(".worktreeinclude"), "*")?;
    let (copied, skipped) = include::copy(&src, &dst).await?;
    assert!(copied.is_empty());
    assert_eq!(skipped, ["local/a", "tracked"]);
    assert!(!dir.join("a").exists() && !dst.join("tracked").exists());
    assert!(!include::permitted("sub/.GiT/config"));
    Ok(())
}
