//! 清理回执 FD 由进程内首个启动的 Runtime 认领。此测试须独占测试进程。
use areal_runtime_protocol::{Error, ErrorCode};
use std::{fs::OpenOptions, os::fd::IntoRawFd};

#[tokio::test]
async fn reject_startup_persists_cleanup_fd_only_after_confirmed_rollback() {
    // 普通 cargo test 会并发执行 transport 用例，只有独立子进程可以设置清理 FD。
    const CHILD: &str = "AREAL_TEST_CLEANUP_FD_CHILD";
    let Some(done) = std::env::var_os(CHILD) else {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "cleanup_fd::reject_startup_persists_cleanup_fd_only_after_confirmed_rollback",
            ])
            .env(CHILD, &done)
            .status()
            .unwrap();
        // libtest 的精确筛选即使匹配零个用例也会成功退出。
        assert!(status.success() && done.is_file(), "{status}");
        return;
    };
    for (code, expected) in [
        (ErrorCode::Unavailable, Some(true)),
        (ErrorCode::CleanupFailed, None),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("runtime-cleanup.json");
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        let cleanup_fd = file.try_clone().unwrap().into_raw_fd();
        unsafe { std::env::set_var("AREAL_RUNTIME_CLEANUP_FD", cleanup_fd.to_string()) };

        let (client, server) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(server);
        let service = tokio::spawn(areal_runtime::reject_startup(
            read,
            write,
            Error::new(code, "native executor cannot initialize"),
        ));
        let (read, write) = tokio::io::split(client);
        let client = match areal_runtime_client::Client::connect(read, write).await {
            Ok(_) => panic!("failed initialization must not yield a Runtime client"),
            Err(error) => error,
        };
        assert_eq!(client.code, code);
        let result = service.await.unwrap();
        if code == ErrorCode::CleanupFailed {
            assert_eq!(result.unwrap_err().code, ErrorCode::CleanupFailed);
        } else {
            result.unwrap();
        }
        drop(file);
        let contents = std::fs::read_to_string(&path).unwrap();
        match expected {
            Some(true) => assert_eq!(contents, "{\"cleanupConfirmed\":true}\n"),
            None => assert!(contents.is_empty()),
            _ => unreachable!(),
        }
    }
    std::fs::File::create_new(done).unwrap();
}
