use areal_runtime_protocol::*;
use areal_runtime_supervisor::{
    Config,
    backend::{Backend, Event, Execution},
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

struct NoExecution;

#[tokio::test]
async fn initialization_failure_preserves_cleanup_evidence_through_client_handshake() {
    for (code, cleaned) in [
        (ErrorCode::Unavailable, true),
        (ErrorCode::CleanupFailed, false),
    ] {
        let (client, server) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(server);
        let service = tokio::spawn(areal_runtime::reject_startup(
            read,
            write,
            Error::new(code, "native executor cannot initialize"),
        ));
        let (read, write) = tokio::io::split(client);
        let error = match areal_runtime_client::Client::connect(read, write).await {
            Ok(_) => panic!("failed initialization must not yield a Runtime client"),
            Err(error) => error,
        };
        assert_eq!(error.code, code);
        assert_eq!(
            error.details.as_ref().unwrap()["initializationFailed"],
            true
        );
        assert_eq!(error.details.as_ref().unwrap()["cleanupConfirmed"], cleaned);
        let result = service.await.unwrap();
        if cleaned {
            result.unwrap();
        } else {
            assert_eq!(result.unwrap_err().code, ErrorCode::CleanupFailed);
        }
    }
}

#[tokio::test]
async fn failed_initialization_never_acknowledges_a_non_handshake_request() {
    let (client, server) = tokio::io::duplex(4096);
    let (read, write) = tokio::io::split(server);
    let service = tokio::spawn(areal_runtime::reject_startup(
        read,
        write,
        Error::new(ErrorCode::Unavailable, "sandbox unavailable"),
    ));
    let (read, mut write) = tokio::io::split(client);
    write
        .write_all(
            format!(
                "{}\n",
                json!({"id":1,"method":"process.start","params":{"protocolVersion":VERSION}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert_eq!(
        service.await.unwrap().unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    assert!(
        BufReader::new(read)
            .lines()
            .next_line()
            .await
            .unwrap()
            .is_none()
    );
}

#[async_trait]
impl Backend for NoExecution {
    async fn start(&self, _: Execution) -> Result<mpsc::Receiver<Event>> {
        panic!("invalid request reached executor");
    }
    async fn terminate(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn private_transport_requires_handshake_and_rejects_unadvertised_privileges() {
    let dir = tempfile::tempdir().unwrap();
    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let epoch = runtime.connection_info().runtime_epoch;
    let (client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let service = tokio::spawn(areal_runtime::serve(
        read,
        write,
        host,
        CancellationToken::new(),
    ));
    let (read, mut write) = tokio::io::split(client);
    let mut read = BufReader::new(read).lines();
    let cases = [
        (
            json!({"id":1,"method":"scope.get","params":{"scopeId":root}}),
            Some("UNAUTHENTICATED"),
        ),
        (
            json!({"id":2,"method":"connection.open","params":{"protocolVersion":"invalid"}}),
            Some("UNSUPPORTED"),
        ),
        (
            json!({"id":3,"method":"connection.open","params":{"protocolVersion":VERSION}}),
            None,
        ),
        (
            json!({"id":4,"method":"process.start","params":{"operationId":format!("{epoch}:op:{}",uuid::Uuid::new_v4()),
            "scopeId":root,"argv":["/usr/bin/true"],"cwd":"workspace://repo","sandbox":null}}),
            Some("INVALID_ARGUMENT"),
        ),
        (
            json!({"id":5,"method":"fs.write","params":{}}),
            Some("UNSUPPORTED"),
        ),
        (
            json!({"id":6,"method":"connection.close","params":{}}),
            None,
        ),
    ];
    for (request, expected) in cases {
        write
            .write_all(format!("{request}\n").as_bytes())
            .await
            .unwrap();
        let line = tokio::time::timeout(Duration::from_secs(3), read.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let response: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], request["id"]);
        assert_eq!(
            response.get("error").map(|e| e["code"].as_str().unwrap()),
            expected
        );
    }
    service.await.unwrap().unwrap();
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);
}

#[tokio::test]
async fn a_client_that_never_reads_cannot_leave_the_response_writer_running() {
    let dir = tempfile::tempdir().unwrap();
    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let (mut client, server) = tokio::io::duplex(32);
    let (read, write) = tokio::io::split(server);
    let service = tokio::spawn(areal_runtime::serve(
        read,
        write,
        host,
        CancellationToken::new(),
    ));
    let flood = tokio::spawn(async move {
        for id in 0..100 {
            if client
                .write_all(
                    format!("{}\n", json!({"id":id,"method":"scope.get","params":{}})).as_bytes(),
                )
                .await
                .is_err()
            {
                break;
            }
        }
        // 保持客户端存活，避免把 EOF 当成慢消费者问题的解决方式。
        tokio::time::sleep(Duration::from_secs(10)).await;
    });
    let result = tokio::time::timeout(Duration::from_secs(4), service)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.unwrap_err().code, ErrorCode::Unavailable);
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);
    flood.abort();
    let _ = flood.await;
}

#[tokio::test]
async fn signal_grace_allows_core_connection_close_while_rejecting_new_work() {
    let dir = tempfile::tempdir().unwrap();
    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let (client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let stop = CancellationToken::new();
    let service = tokio::spawn(areal_runtime::serve_with_grace(
        read,
        write,
        host,
        stop.clone(),
        Duration::from_secs(2),
    ));
    let (read, write) = tokio::io::split(client);
    let client = areal_runtime_client::Client::connect(read, write)
        .await
        .unwrap();

    stop.cancel();
    stop.cancel();

    let create_error = client
        .create_scope(CreateScope {
            operation_id: client.operation_id(),
            parent_scope_id: root.clone(),
            owner: Owner {
                task_id: "draining-task".into(),
                plugin_instance_id: None,
            },
            permissions: PermissionRequest::default(),
            limits: LimitRequest::default(),
        })
        .await
        .unwrap_err();
    assert_eq!(create_error.code, ErrorCode::Unavailable);

    let start_error = client
        .start(StartProcess {
            required_read_path: None,
            operation_id: client.operation_id(),
            scope_id: root.clone(),
            argv: vec!["/usr/bin/true".into()],
            cwd: "workspace://repo".into(),
            env: Default::default(),
            tty: false,
            pipe_stdin: false,
            detach: false,
            limits: LimitRequest::default(),
        })
        .await
        .unwrap_err();
    assert_eq!(start_error.code, ErrorCode::Unavailable);

    assert!(client.status().await.is_ok());

    tokio::time::sleep(Duration::from_millis(80)).await;
    client.shutdown().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);
}

#[tokio::test]
async fn signal_grace_expires_when_core_hangs() {
    let dir = tempfile::tempdir().unwrap();
    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let (client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let stop = CancellationToken::new();
    let service = tokio::spawn(areal_runtime::serve_with_grace(
        read,
        write,
        host,
        stop.clone(),
        Duration::from_millis(80),
    ));
    let (read, write) = tokio::io::split(client);
    let _client = areal_runtime_client::Client::connect(read, write)
        .await
        .unwrap();

    stop.cancel();

    tokio::time::timeout(Duration::from_secs(1), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);
}

#[tokio::test]
async fn signal_grace_exits_immediately_on_eof_or_zero_grace() {
    let dir = tempfile::tempdir().unwrap();
    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let (client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let stop = CancellationToken::new();
    let service = tokio::spawn(areal_runtime::serve_with_grace(
        read,
        write,
        host,
        stop.clone(),
        Duration::from_secs(10),
    ));
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();
    write
        .write_all(
            format!(
                "{}\n",
                json!({"id":1,"method":"connection.open","params":{"protocolVersion":VERSION}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let open_line = tokio::time::timeout(Duration::from_secs(1), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let open_response: Value = serde_json::from_str(&open_line).unwrap();
    assert!(open_response.get("error").is_none());

    stop.cancel();
    write.shutdown().await.unwrap();

    tokio::time::timeout(Duration::from_secs(1), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);
    drop(lines);

    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let runtime = host.supervisor();
    let root = runtime.connection_info().root_scope_id;
    let (client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let stop = CancellationToken::new();
    let service = tokio::spawn(areal_runtime::serve(read, write, host, stop.clone()));
    let (read, write) = tokio::io::split(client);
    let _client = areal_runtime_client::Client::connect(read, write)
        .await
        .unwrap();

    stop.cancel();

    tokio::time::timeout(Duration::from_secs(1), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(runtime.scope(&root).unwrap().state, ScopeState::Closed);

    let host =
        RuntimeHost::with_backend(Config::read_only(dir.path().into()), Arc::new(NoExecution))
            .await
            .unwrap();
    let (_client, server) = tokio::io::duplex(16 * 1024);
    let (read, write) = tokio::io::split(server);
    let stop = CancellationToken::new();
    let service = tokio::spawn(areal_runtime::serve_with_grace(
        read,
        write,
        host,
        stop.clone(),
        Duration::from_secs(10),
    ));

    stop.cancel();

    tokio::time::timeout(Duration::from_secs(1), service)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
use areal_runtime::components::RuntimeHost;

struct HeldProcess(CancellationToken);

#[async_trait]
impl Backend for HeldProcess {
    async fn start(&self, execution: Execution) -> Result<mpsc::Receiver<Event>> {
        let (tx, rx) = mpsc::channel(3);
        let release = self.0.clone();
        tokio::spawn(async move {
            if execution.trusted_executable.is_some() {
                tx.send(Event::Output(
                    OutputStream::Stdout,
                    br#"{"result":{"stat":true}}"#.to_vec(),
                ))
                .await
                .unwrap();
            } else {
                release.cancelled().await;
            }
            tx.send(Event::Exited {
                exit_code: Some(0),
                signal: None,
                sandbox_denied: false,
                background_descendants_signalled: false,
            })
            .await
            .unwrap();
            tx.send(Event::Closed).await.unwrap();
        });
        Ok(rx)
    }
    async fn terminate(&self, _: &str) -> Result<()> {
        self.0.cancel();
        Ok(())
    }
    async fn shutdown(&self) -> Result<()> {
        self.0.cancel();
        Ok(())
    }
}

#[tokio::test]
async fn process_waiters_leave_execution_and_cleanup_available() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = Config::read_only(dir.path().into());
    config.file_helper = Some(std::env::current_exe().unwrap());
    let release = CancellationToken::new();
    let host = RuntimeHost::with_backend(config, Arc::new(HeldProcess(release.clone())))
        .await
        .unwrap();
    let (client, server) = tokio::io::duplex(128 * 1024);
    let (read, write) = tokio::io::split(server);
    let service = tokio::spawn(areal_runtime::serve(
        read,
        write,
        host,
        CancellationToken::new(),
    ));
    let (read, write) = tokio::io::split(client);
    let client = areal_runtime_client::Client::connect(read, write)
        .await
        .unwrap();
    let root = &client.info().root_scope_id;
    let process = client
        .start(StartProcess {
            required_read_path: None,
            operation_id: client.operation_id(),
            scope_id: root.clone(),
            argv: vec!["held".into()],
            cwd: "workspace://repo".into(),
            env: Default::default(),
            tty: false,
            pipe_stdin: false,
            detach: false,
            limits: LimitRequest::default(),
        })
        .await
        .unwrap();
    let mut waits = Vec::new();
    for count in [32, 112] {
        while waits.len() < count {
            let mut wait = Box::pin(client.wait(&process.process_id));
            assert!(futures_util::poll!(&mut wait).is_pending());
            waits.push(wait);
        }
        // 同一管道上的查询回执证明前面所有等待已过 daemon 准入点。退出后逐个验收，防止过载拒绝造成假阳性。
        assert_eq!(
            client.process(&process.process_id).await.unwrap().state,
            ProcessState::Running
        );
        let scope = client
            .create_scope(CreateScope {
                operation_id: client.operation_id(),
                parent_scope_id: root.clone(),
                owner: Owner {
                    task_id: "cleanup".into(),
                    plugin_instance_id: None,
                },
                permissions: PermissionRequest::default(),
                limits: LimitRequest::default(),
            })
            .await
            .unwrap();
        let result = client
            .filesystem(FileRequest {
                operation_id: client.operation_id(),
                scope_id: root.clone(),
                command: FileCommand::Stat {
                    path: "workspace://repo/file".into(),
                },
            })
            .await;
        let closed =
            tokio::time::timeout(Duration::from_secs(3), client.close_scope(&scope.scope_id)).await;
        assert_eq!(result.unwrap(), json!({"stat":true}));
        assert_eq!(closed.unwrap().unwrap().state, ScopeState::Closed);
        assert!(!release.is_cancelled());
    }
    release.cancel();
    for wait in waits {
        assert_eq!(wait.await.unwrap().state, ProcessState::Exited);
    }
    client.shutdown().await.unwrap();
    service.await.unwrap().unwrap();
}
