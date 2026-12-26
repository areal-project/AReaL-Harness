use super::*;
use std::cell::Cell;
use tokio::sync::Notify;

struct Publication<'a> {
    core: &'a Rpc,
    origin: &'a str,
    publisher: &'a str,
    claim_lock: PathBuf,
    catalog_reads: Cell<usize>,
    published: Cell<bool>,
    inspecting: Notify,
    committed: Notify,
}
impl AdmissionRpc for Publication<'_> {
    async fn request(&self, project: &str, method: &str, params: Value) -> Result<Value> {
        if method == "areal/task/list" && project == self.publisher {
            self.catalog_reads.set(self.catalog_reads.get() + 1);
            if self.published.get() {
                assert!(self.claim_lock.is_file());
                return Ok(json!({"data":[self.core.task],"nextCursor":null,"hasMore":false}));
            }
        }
        if method == "areal/server/status" && project == self.origin {
            self.inspecting.notify_one();
            self.committed.notified().await;
        }
        self.core.request(project, method, params).await
    }
}

#[tokio::test]
async fn future_schedule_committed_after_initial_catalog_blocks_the_new_exclusive_author() {
    for from_peer in [false, true] {
        let base = tempfile::tempdir().unwrap();
        let (project, mut core) = fixture(base.path());
        standalone(&project);
        let mut peer = project.clone();
        peer.registration.project_id = "peer".into();
        peer.legacy_project_id = "b".repeat(24);
        peer.registration.source = ProjectSource::Gui {
            profile: base.path().join("profile"),
            legacy_project_id: peer.legacy_project_id.clone(),
        };
        let independent = create_params("exclusive", "anchor", "a");
        let mut source = create_params("source-request", "anchor", "b");
        source["sourceThreadId"] = json!("source");
        core.empty_catalog = true;
        core.task["runs"] = json!([]);
        core.task["nextRunAt"] = json!(4_000_000_000i64);
        core.status.insert(
            project.registration.project_id.clone(),
            preparing_status(&independent),
        );
        let publisher = if from_peer { &peer } else { &project };
        let peers = std::slice::from_ref(&peer);
        let rpc = Publication {
            core: &core,
            origin: &project.registration.project_id,
            publisher: &publisher.registration.project_id,
            claim_lock: project.metadata_home.join("workspace-authors/claim.lock"),
            catalog_reads: Cell::new(0),
            published: Cell::new(false),
            inspecting: Notify::new(),
            committed: Notify::new(),
        };
        let source_peer = if from_peer { &project } else { &peer };
        prepare(publisher, std::slice::from_ref(source_peer), &source, &rpc)
            .await
            .unwrap();
        rpc.catalog_reads.set(0);
        // 来源创建已收到 Host 准入，Core 可以在独占创建持锁检查活动时发布休眠任务。
        let publish = async {
            rpc.inspecting.notified().await;
            assert!(rpc.claim_lock.is_file());
            assert_eq!(rpc.catalog_reads.get(), 1);
            rpc.published.set(true);
            rpc.committed.notify_one();
        };
        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(prepare(&project, peers, &independent, &rpc), publish)
        })
        .await
        .expect("exclusive inspection must reach the source publication");
        assert!(outcome.is_err(), "the new future task must block ownership");
        assert_eq!(rpc.catalog_reads.get(), 2);
        assert!(reservation(&project).unwrap().is_none());
        assert_eq!(
            std::fs::read_dir(project.metadata_home.join("workspace-authors"))
                .unwrap()
                .map(|v| v.unwrap().file_name())
                .collect::<Vec<_>>(),
            vec!["claim.lock"]
        );
    }
}

#[tokio::test]
async fn partially_published_exclusive_author_only_recovers_the_original_create() {
    let base = tempfile::tempdir().unwrap();
    let (project, mut rpc) = fixture(base.path());
    standalone(&project);
    rpc.empty_catalog = true;
    let original = create_params("request", "anchor", "a");
    rpc.status.insert(
        project.registration.project_id.clone(),
        preparing_status(&original),
    );
    prepare(&project, &[], &original, &rpc).await.unwrap();
    let root = &project.registration.workspace;
    let owner = project
        .metadata_home
        .join("workspace-authors")
        .join(format!(
            "{}.json",
            storage::digest(root.as_os_str().as_encoded_bytes())
        ));
    let first: Value = read_optional(&owner).unwrap().unwrap();
    let second = reservation_file(&project).unwrap();
    std::fs::remove_file(&second).unwrap();
    for changed in [
        create_params("request", "anchor", "b"),
        create_params("request", "coordinator", "a"),
    ] {
        rpc.status.insert(
            project.registration.project_id.clone(),
            preparing_status(&changed),
        );
        assert!(
            prepare(&project, &[], &changed, &rpc).await.is_err(),
            "a partial reservation must not adopt a different request body or anchor"
        );
        assert!(!second.exists());
        assert_eq!(read_optional::<Value>(&owner).unwrap().unwrap(), first);
    }
    let retry = create_params("request", "anchor", "a");
    rpc.status.insert(
        project.registration.project_id.clone(),
        preparing_status(&retry),
    );
    let mut unbound = first.clone();
    for field in ["requestId", "creationDigest", "anchorThreadId"] {
        unbound.as_object_mut().unwrap().remove(field);
    }
    storage::write(&owner, &unbound).unwrap();
    assert!(prepare(&project, &[], &retry, &rpc).await.is_err());
    assert!(!second.exists());
    storage::write(&owner, &first).unwrap();
    prepare(&project, &[], &retry, &rpc).await.unwrap();
    assert_eq!(
        reservation(&project).unwrap().unwrap().extra["creationDigest"],
        "a".repeat(64)
    );
    assert_eq!(read_optional::<Value>(&owner).unwrap().unwrap(), first);
}

#[tokio::test]
async fn ordinary_writes_check_peer_pages_and_respect_reserved_authors() {
    struct Peer<'a> {
        core: &'a Rpc,
        pages: Cell<usize>,
    }
    impl AdmissionRpc for Peer<'_> {
        async fn request(&self, project: &str, method: &str, params: Value) -> Result<Value> {
            match method {
                "thread/read" => self.core.request(project, method, params).await,
                "areal/task/list" if project == "peer" => {
                    self.pages.set(self.pages.get() + 1);
                    let mut row = self.core.task.clone();
                    if params["after"].is_null() {
                        row["sourceThreadId"] = Value::Null;
                        Ok(json!({"data":[row],"nextCursor":"task","hasMore":true}))
                    } else {
                        assert_eq!(params["after"], "task");
                        row["id"] = json!("task2");
                        Ok(json!({"data":[row],"nextCursor":null,"hasMore":false}))
                    }
                }
                "areal/task/list" => Ok(json!({"data":[],"nextCursor":null,"hasMore":false})),
                _ => panic!("unexpected admission RPC {method}"),
            }
        }
    }
    let base = tempfile::tempdir().unwrap();
    let (project, mut core) = fixture(base.path());
    core.threads.get_mut("source").unwrap()["goals"] =
        json!({"goal":{"id":"goal","threadId":"source","status":"active"}});
    let mut peer = project.clone();
    peer.registration.project_id = "peer".into();
    peer.registration.source = ProjectSource::Cli;
    peer.legacy_project_id = "peer".into();
    let peers = &[peer];
    let rpc = Peer {
        core: &core,
        pages: Cell::new(0),
    };
    let params = json!({"threadId":"source"});
    for name in ["send", "continue", "steer", "manage"] {
        command(&project, peers, name, &params, &rpc).await.unwrap();
    }
    assert_eq!(rpc.pages.get(), 8);
    author(&project, "schedule:reserved");
    let blocked = command(&project, peers, "send", &params, &rpc)
        .await
        .unwrap_err();
    assert_eq!(
        blocked.downcast_ref::<crate::wire::Error>().unwrap().code,
        "scheduleWorkspaceRequired"
    );
}

#[tokio::test]
async fn killed_claim_owner_keeps_the_same_inode_and_overlapping_author_fence() -> Result<()> {
    const CHILD: &str = "AREAL_TEST_CLAIM_DIRECTORY";
    if let Some(dir) = std::env::var_os(CHILD) {
        let directory = Path::new(&dir);
        let _lease = claim_lock(directory).await?;
        std::fs::write(directory.join("ready"), b"")?;
        tokio::time::sleep(Duration::from_secs(15)).await;
        anyhow::bail!("holder was not killed");
    }
    let root = tempfile::tempdir()?;
    let dir = root.path();
    let mut process = tokio::process::Command::new(std::env::current_exe()?)
        .arg("killed_claim_owner_keeps_the_same_inode_and_overlapping_author_fence")
        .env(CHILD, dir)
        .kill_on_drop(true)
        .spawn()?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !dir.join("ready").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    let path = dir.join("claim.lock");
    let original = storage::open_private(&path, false)?;
    assert!(fs2::FileExt::try_lock_exclusive(&original).is_err());
    process.kill().await?;
    let _lock = claim_lock(dir).await?;
    storage::check_lock_identity(&original, &path)?;
    let author = dir.join("checkout");
    storage::write(
        &dir.join("author.json"),
        &json!({"version":1,"root":author,"projectId":"owner","sessionId":"schedule:original"}),
    )?;
    assert!(overlapping(dir, &author.join("child"), false).is_err());
    assert!(overlapping(dir, dir, false).is_err());
    assert!(overlapping(dir, &dir.join("sibling"), false).is_ok());
    Ok(())
}
