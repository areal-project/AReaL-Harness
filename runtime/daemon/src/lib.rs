//! 仅通过继承的私有 stdin/stdout 接受一个调用方；关闭输入即撤销连接资源。
pub mod components;
use areal_runtime_protocol::*;
use areal_runtime_supervisor::Supervisor;
use components::RuntimeHost;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::File,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::{Semaphore, mpsc},
};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    sync::CancellationToken,
    task::TaskTracker,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: Value,
    method: String,
    params: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Open {
    protocol_version: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScopeId {
    scope_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProcessId {
    process_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationId {
    operation_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

struct CleanupReport {
    file: File,
    // 保持认领锁直到回执文件释放，避免同一进程中的并行 Runtime
    // 共同读取并写入一个继承描述符。
    _claim_lock: tokio::sync::OwnedMutexGuard<()>,
}

static CLAIM_LOCK: std::sync::OnceLock<Arc<tokio::sync::Mutex<()>>> = std::sync::OnceLock::new();

async fn claim_cleanup_report() -> Result<Option<CleanupReport>> {
    let claim_lock = CLAIM_LOCK
        .get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
        .lock_owned()
        .await;
    match std::env::var("AREAL_RUNTIME_CLEANUP_FD") {
        Ok(value) => {
            let fd: i32 = value.parse().map_err(|_| {
                Error::new(ErrorCode::InvalidArgument, "invalid cleanup descriptor")
            })?;
            if fd < 3 {
                return Err(Error::new(
                    ErrorCode::InvalidArgument,
                    "invalid cleanup descriptor",
                ));
            }
            // 该描述符只属于当前 Runtime。先撤掉进程环境变量，避免后续
            // 重启或并发初始化再次认领同一个描述符。
            unsafe { std::env::remove_var("AREAL_RUNTIME_CLEANUP_FD") };
            // 先 dup 再手动关闭继承描述符。环境变量可能在并行测试或重入
            // 初始化中被同时读取，不能用 `from_raw_fd` 让多个 `File` 共同
            // 认为自己拥有同一个原始描述符，否则二次 drop 会触发 IO Safety。
            let owned_fd = unsafe { libc::dup(fd) };
            unsafe { libc::close(fd) };
            if owned_fd < 0 {
                return Err(Error::new(
                    ErrorCode::Unavailable,
                    "claim cleanup descriptor",
                ));
            }
            use std::os::fd::FromRawFd;
            Ok(Some(CleanupReport {
                file: unsafe { File::from_raw_fd(owned_fd) },
                _claim_lock: claim_lock,
            }))
        }
        Err(std::env::VarError::NotPresent) => {
            drop(claim_lock);
            Ok(None)
        }
        Err(_) => Err(Error::new(
            ErrorCode::InvalidArgument,
            "invalid cleanup descriptor",
        )),
    }
}

fn persist_cleanup_report(report: &mut Option<CleanupReport>) -> Result<()> {
    if let Some(report) = report {
        use std::io::Write;
        report
            .file
            .write_all(b"{\"cleanupConfirmed\":true}\n")
            .and_then(|_| report.file.sync_all())
            .map_err(|_| Error::new(ErrorCode::Unavailable, "persist Runtime cleanup proof"))?;
    }
    Ok(())
}

/// 启动回滚后仍通过握手返回原因；不能把没有清理回执的 EOF 当作可安全降级。
pub async fn reject_startup<R, W>(read: R, mut write: W, mut error: Error) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let cleaned = error.code != ErrorCode::CleanupFailed;
    let mut cleanup_report = claim_cleanup_report().await?;
    error.details = Some(json!({"initializationFailed":true,"cleanupConfirmed":cleaned}));
    let reported = tokio::time::timeout(Duration::from_secs(4), async {
        let mut frames = FramedRead::new(read, LinesCodec::new_with_max_length(MAX_FRAME_BYTES));
        let frame = frames
            .next()
            .await
            .ok_or_else(|| Error::new(ErrorCode::Unavailable, "Runtime startup transport closed"))?
            .map_err(|_| Error::new(ErrorCode::InvalidRequest, "invalid startup frame"))?;
        let request: Request = serde_json::from_str(&frame)
            .map_err(|_| Error::new(ErrorCode::InvalidRequest, "invalid startup request"))?;
        let valid_id = request
            .id
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 128)
            || request.id.is_i64()
            || request.id.is_u64();
        let open: Open = serde_json::from_value(request.params)
            .map_err(|_| Error::new(ErrorCode::InvalidRequest, "expected connection.open"))?;
        if !valid_id || request.method != "connection.open" || open.protocol_version != VERSION {
            return Err(Error::new(
                ErrorCode::InvalidRequest,
                "expected a valid connection.open",
            ));
        }
        let mut bytes = serde_json::to_vec(&response(request.id, Err(error.clone()))).unwrap();
        bytes.push(b'\n');
        write
            .write_all(&bytes)
            .await
            .map_err(|_| Error::new(ErrorCode::Unavailable, "Runtime startup response failed"))?;
        write
            .flush()
            .await
            .map_err(|_| Error::new(ErrorCode::Unavailable, "Runtime startup response failed"))
    })
    .await
    .map_err(|_| {
        Error::new(
            ErrorCode::Unavailable,
            "Runtime startup handshake timed out",
        )
    })?;
    if cleaned {
        persist_cleanup_report(&mut cleanup_report)?;
        reported
    } else {
        Err(error)
    }
}

pub async fn serve<R, W>(
    read: R,
    write: W,
    host: Arc<RuntimeHost>,
    stop: CancellationToken,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    serve_with_grace(read, write, host, stop, Duration::ZERO).await
}

pub async fn serve_with_grace<R, W>(
    read: R,
    write: W,
    host: Arc<RuntimeHost>,
    stop: CancellationToken,
    signal_grace: Duration,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut cleanup_report = claim_cleanup_report().await?;
    let runtime = host.supervisor();
    let (responses, mut outgoing) = mpsc::channel::<Value>(64);
    // 多个等待可能随同一进程退出同时完成。单独缓冲回执，避免挤占执行与撤销的输出队列。
    const MAX_WAITS: usize = 112;
    let (wait_responses, mut exits) = mpsc::channel::<Value>(MAX_WAITS);
    let (close_response, mut closing) = tokio::sync::oneshot::channel::<Value>();
    let transport_abort = CancellationToken::new();
    let writer_abort = transport_abort.clone();
    let mut writer = tokio::spawn(async move {
        let mut write = write;
        loop {
            let response = tokio::select! {
                Some(response) = outgoing.recv() => response,
                Some(response) = exits.recv() => response,
                // 客户端收到关闭确认即停止读管道，必须先写完两个队列中的所有已受理回执。
                else => match closing.try_recv() {
                    Ok(ack) => ack,
                    Err(_) => break,
                },
            };
            let mut bytes = serde_json::to_vec(&response).expect("serializable response");
            bytes.push(b'\n');
            if write.write_all(&bytes).await.is_err() || write.flush().await.is_err() {
                writer_abort.cancel();
                return Err(Error::new(
                    ErrorCode::Unavailable,
                    "Runtime output transport closed",
                ));
            }
        }
        Ok(())
    });
    let requests = TaskTracker::new();
    let in_flight = Arc::new(Mutex::new(HashSet::new()));
    let permits = Arc::new(Semaphore::new(32));
    let wait_permits = Arc::new(Semaphore::new(MAX_WAITS));
    let mut frames = FramedRead::new(read, LinesCodec::new_with_max_length(MAX_FRAME_BYTES));
    let mut initialized = false;
    let mut close_id = None;
    let mut draining_deadline: Option<tokio::time::Instant> = None;
    loop {
        let frame = tokio::select! {
            biased;
            _ = transport_abort.cancelled() => break,
            _ = async {
                match draining_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => break,
            _ = stop.cancelled(), if draining_deadline.is_none() => {
                if !initialized || signal_grace.is_zero() {
                    break;
                }
                // 广播 SIGTERM 下为已握手连接保留宽限期，让 Core 通过 connection.close 有序收尾。
                draining_deadline = Some(tokio::time::Instant::now() + signal_grace);
                continue;
            }
            frame = frames.next() => frame,
        };
        let Some(frame) = frame else {
            break;
        };
        let frame = match frame {
            Ok(frame) => frame,
            Err(_) => {
                send(
                    &responses,
                    response(
                        Value::Null,
                        Err(Error::new(
                            ErrorCode::InvalidRequest,
                            "frame exceeds limit or transport failed",
                        )),
                    ),
                    &transport_abort,
                );
                break;
            }
        };
        let request: Request = match serde_json::from_str(&frame) {
            Ok(request) => request,
            Err(_) => {
                send(
                    &responses,
                    response(
                        Value::Null,
                        Err(Error::new(
                            ErrorCode::InvalidRequest,
                            "expected id, method and object params",
                        )),
                    ),
                    &transport_abort,
                );
                continue;
            }
        };
        let valid_id = request
            .id
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 128)
            || request.id.is_i64()
            || request.id.is_u64();
        if !valid_id || !request.params.is_object() {
            send(
                &responses,
                response(
                    Value::Null,
                    Err(Error::new(
                        ErrorCode::InvalidRequest,
                        "invalid request id or params",
                    )),
                ),
                &transport_abort,
            );
            continue;
        }
        if request.method == "connection.open" {
            let result = if initialized {
                Err(Error::new(
                    ErrorCode::Conflict,
                    "connection is already initialized",
                ))
            } else {
                parse::<Open>(request.params).and_then(|open| {
                    if open.protocol_version != VERSION {
                        Err(Error::new(
                            ErrorCode::Unsupported,
                            "unsupported Runtime protocol version",
                        ))
                    } else {
                        initialized = true;
                        Ok(json!(runtime.connection_info()))
                    }
                })
            };
            send(&responses, response(request.id, result), &transport_abort);
            continue;
        }
        if !initialized {
            send(
                &responses,
                response(
                    request.id,
                    Err(Error::new(
                        ErrorCode::Unauthenticated,
                        "connection.open is required",
                    )),
                ),
                &transport_abort,
            );
            continue;
        }
        let key = request.id.to_string();
        if in_flight.lock().unwrap().contains(&key) {
            send(
                &responses,
                response(
                    request.id,
                    Err(Error::new(
                        ErrorCode::Conflict,
                        "request id is already in flight",
                    )),
                ),
                &transport_abort,
            );
            continue;
        }
        if request.method == "connection.close" {
            if let Err(error) = parse::<Empty>(request.params) {
                send(
                    &responses,
                    response(request.id, Err(error)),
                    &transport_abort,
                );
                continue;
            }
            close_id = Some(request.id);
            break;
        }
        if draining_deadline.is_some() && is_work_creating_method(&request.method) {
            send(
                &responses,
                response(
                    request.id,
                    Err(Error::new(
                        ErrorCode::Unavailable,
                        "Runtime is shutting down",
                    )),
                ),
                &transport_abort,
            );
            continue;
        }
        // 控制与查询不占长等待许可，避免 process.wait 洪水阻止撤销。
        if let Some(result) = immediate(&runtime, &request.method, request.params.clone()) {
            send(&responses, response(request.id, result), &transport_abort);
            continue;
        }
        let (pool, replies) = if request.method == "process.wait" {
            (&wait_permits, &wait_responses)
        } else {
            (&permits, &responses)
        };
        let permit = match pool.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                send(
                    &responses,
                    response(
                        request.id,
                        Err(Error::new(
                            ErrorCode::ResourceExhausted,
                            "too many pending Runtime requests",
                        )),
                    ),
                    &transport_abort,
                );
                continue;
            }
        };
        in_flight.lock().unwrap().insert(key.clone());
        let pending = in_flight.clone();
        let runtime = runtime.clone();
        let responses = replies.clone();
        let transport_abort = transport_abort.clone();
        requests.spawn(async move {
            let _permit = permit;
            let result = dispatch(runtime, &request.method, request.params).await;
            send(&responses, response(request.id, result), &transport_abort);
            pending.lock().unwrap().remove(&key);
        });
    }
    let cleanup = host.shutdown().await;
    requests.close();
    requests.wait().await;
    if cleanup.is_ok() {
        persist_cleanup_report(&mut cleanup_report)?;
    }
    if let Some(id) = close_id {
        let _ = close_response.send(response(
            id,
            cleanup.clone().map(|_| json!({"closed":true})),
        ));
    }
    drop(wait_responses);
    drop(responses);
    let output = match tokio::time::timeout(Duration::from_secs(2), &mut writer).await {
        Ok(Ok(result)) => result,
        _ => {
            writer.abort();
            let _ = writer.await;
            Err(Error::new(
                ErrorCode::Unavailable,
                "Runtime response writer did not drain",
            ))
        }
    };
    cleanup?;
    output
}
fn is_work_creating_method(method: &str) -> bool {
    matches!(
        method,
        "scope.create"
            | "scope.createParticipant"
            | "process.start"
            | "process.startQueued"
            | "fs.execute"
    )
}
fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params).map_err(|_| {
        Error::new(
            ErrorCode::InvalidArgument,
            "invalid, missing or unsupported parameters",
        )
    })
}
fn immediate(runtime: &Supervisor, method: &str, params: Value) -> Option<Result<Value>> {
    Some(match method {
        "scope.createParticipant" => parse(params)
            .and_then(|request| runtime.create_participant_scope(request))
            .map(|value| json!(value)),
        "scope.check" => parse(params)
            .and_then(|request| runtime.check_scope(request))
            .map(|v| json!(v)),
        "scope.create" => {
            let mut params = params;
            let source = params
                .as_object_mut()
                .and_then(|v| v.remove("source"))
                .map(parse)
                .transpose();
            source
                .and_then(|source| runtime.create_owned_scope(source, parse(params)?))
                .map(|v| json!(v))
        }
        "scope.get" => parse::<ScopeId>(params)
            .and_then(|p| runtime.scope(&p.scope_id))
            .map(|v| json!(v)),
        "scope.revoke" => parse::<ScopeId>(params)
            .and_then(|p| runtime.revoke(&p.scope_id))
            .map(|v| json!(v)),
        "owner.revoke" => parse(params)
            .and_then(|request| runtime.revoke_owner(request))
            .map(|v| json!(v)),
        "runtime.status" => parse::<Empty>(params).map(|_| runtime.status()),
        "process.get" => parse::<ProcessId>(params)
            .and_then(|p| runtime.process(&p.process_id))
            .map(|v| json!(v)),
        "process.terminate" => parse::<ProcessId>(params)
            .and_then(|p| runtime.terminate(&p.process_id))
            .map(|_| json!({"accepted":true})),
        "operation.get" => parse::<OperationId>(params)
            .and_then(|p| runtime.operation(&p.operation_id))
            .map(|v| json!(v)),
        "process.start"
        | "process.startQueued"
        | "process.write"
        | "process.resize"
        | "process.closeStdin"
        | "scope.waitClosed"
        | "process.wait"
        | "output.read"
        | "fs.execute" => {
            return None;
        }
        _ => Err(Error::new(
            ErrorCode::Unsupported,
            "method is not in this Runtime's advertised capabilities",
        )),
    })
}
async fn dispatch(runtime: Arc<Supervisor>, method: &str, params: Value) -> Result<Value> {
    match method {
        "fs.execute" => runtime.filesystem(parse(params)?).await,
        "process.write" => runtime.write(parse(params)?).await,
        "process.resize" => runtime.resize(parse(params)?).await,
        "process.closeStdin" => runtime.close_stdin(parse(params)?).await,
        "process.start" => Ok(json!(runtime.start(parse(params)?).await?)),
        "process.startQueued" => Ok(json!(runtime.start_queued(parse(params)?).await?)),
        "scope.waitClosed" => Ok(json!(
            runtime
                .wait_closed(&parse::<ScopeId>(params)?.scope_id)
                .await?
        )),
        "process.wait" => Ok(json!(
            runtime
                .wait_process(&parse::<ProcessId>(params)?.process_id)
                .await?
        )),
        "output.read" => Ok(json!(runtime.output(parse(params)?).await?)),
        _ => Err(Error::new(
            ErrorCode::Unsupported,
            "method is not supported",
        )),
    }
}
fn response(id: Value, result: Result<Value>) -> Value {
    match result {
        Ok(result) => json!({"id":id,"result":result}),
        Err(error) => json!({"id":id,"error":error}),
    }
}
fn send(sender: &mpsc::Sender<Value>, response: Value, stop: &CancellationToken) {
    if sender.try_send(response).is_err() {
        stop.cancel();
    }
}
