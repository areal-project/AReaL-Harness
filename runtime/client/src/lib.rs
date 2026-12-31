//! Typed private-pipe client. Dropping a waiter never cancels an admitted RPC.
use areal_runtime_protocol::*;
use futures_util::StreamExt;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    process::{Child, Command},
    sync::{mpsc, oneshot, watch},
    time::Instant,
};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    sync::CancellationToken,
};

const TIMEOUT: Duration = Duration::from_secs(90);
const MAX_PENDING: usize = 128;
const MAX_WORK: usize = MAX_PENDING - 16;
const MAX_WAITS: usize = 112;
enum Owner {
    External,
    Child(Child),
    #[cfg(target_os = "macos")]
    InheritedPipes,
}
struct Pending {
    process_wait: bool,
    reply: oneshot::Sender<Result<Value>>,
    deadline: Instant,
}
struct Transport {
    writer: mpsc::Sender<Vec<u8>>,
    pending: Mutex<HashMap<u64, Pending>>,
    next: AtomicU64,
    stop: CancellationToken,
    stopped: watch::Sender<Option<Result<()>>>,
}
type Startup = watch::Receiver<Option<Result<Arc<Client>>>>;
enum Binding {
    Attached(Arc<Transport>),
    Deferred {
        command: Mutex<Option<Box<Command>>>,
        startup: OnceLock<Option<Startup>>,
        active: Arc<OnceLock<Arc<Client>>>,
    },
}
pub struct Client {
    binding: Binding,
    info: ConnectionInfo,
    shutdown: OnceLock<watch::Receiver<Option<Result<()>>>>,
    admission_open: AtomicBool,
}

impl Client {
    pub async fn launch(
        binary: &Path,
        helper: &Path,
        workspace: &Path,
        writable: bool,
    ) -> Result<Arc<Self>> {
        Self::launch_with_limits(binary, helper, workspace, writable, &Limits::default()).await
    }

    /// Launch with trusted deployment ceilings, advertised back by the Runtime.
    pub async fn launch_with_limits(
        binary: &Path,
        helper: &Path,
        workspace: &Path,
        writable: bool,
        limits: &Limits,
    ) -> Result<Arc<Self>> {
        let environment = areal_runtime_host_tools::command_environment(
            &std::env::var_os("PATH").unwrap_or_default(),
        );
        Self::launch_with_command_path(
            binary,
            helper,
            workspace,
            writable,
            limits,
            &environment.unrestricted_path,
        )
        .await
    }

    /// 仅供可信部署或已物化工具链使用；只传 PATH，不继承其余宿主环境。
    pub async fn launch_with_command_path(
        binary: &Path,
        helper: &Path,
        workspace: &Path,
        writable: bool,
        limits: &Limits,
        command_path: &str,
    ) -> Result<Arc<Self>> {
        Self::launch_with_environment(
            binary,
            helper,
            workspace,
            writable,
            limits,
            command_path,
            areal_runtime_protocol::NetworkRequest::Deny,
        )
        .await
    }

    /// 可信调用方传递已授权网络上限；不从模型参数或进程环境推断授权。
    pub async fn launch_with_environment(
        binary: &Path,
        helper: &Path,
        workspace: &Path,
        writable: bool,
        limits: &Limits,
        command_path: &str,
        network: areal_runtime_protocol::NetworkRequest,
    ) -> Result<Arc<Self>> {
        if command_path.len() > 32 * 1024
            || command_path.is_empty()
            || command_path.contains('\0')
            || std::env::split_paths(command_path).any(|path| !path.is_absolute())
        {
            return Err(Error::new(
                ErrorCode::InvalidArgument,
                "trusted command PATH requires bounded absolute directories",
            ));
        }
        if limits.wall_time_ms == 0 || limits.output_bytes == 0 || limits.max_processes == 0 {
            return Err(Error::new(
                ErrorCode::InvalidArgument,
                "invalid Runtime limits",
            ));
        }
        // Use the same trusted Python parent as the local launcher on macOS.
        // Direct Rust-to-Rust spawning can be rejected by the host's AMFI before
        // main. Pipes still belong exclusively to this client and the Runtime.
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut command = Command::new("/usr/bin/python3");
            command.args(["-I", "-S", "-c", "import subprocess,sys; p=subprocess.run(sys.argv[1:]); sys.exit(p.returncode if p.returncode>=0 else 128-p.returncode)"]);
            command.arg(binary);
            command
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = Command::new(binary);
        command
            .arg("--file-helper")
            .arg(helper)
            .arg("--workspace")
            .arg(workspace)
            .arg("--wall-time-ms")
            .arg(limits.wall_time_ms.to_string())
            .arg("--output-bytes")
            .arg(limits.output_bytes.to_string())
            .arg("--max-processes")
            .arg(limits.max_processes.to_string())
            .current_dir(workspace)
            .env_clear()
            .envs(areal_runtime_host_tools::deployment_environment())
            .env("PATH", command_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        if writable {
            command.arg("--allow-write");
        }
        if network == areal_runtime_protocol::NetworkRequest::Inherit {
            command
                .arg("--allow-network")
                .envs(areal_runtime_host_tools::network_environment());
        }
        let mut child = command.spawn().map_err(|_| {
            let mut error = unavailable("cannot launch Runtime");
            // spawn 未成功，没有已经启动的 Runtime 需要清理。
            error.details = Some(json!({"initializationFailed":true,"cleanupConfirmed":true}));
            error
        })?;
        Self::attach(
            child.stdout.take().unwrap(),
            child.stdin.take().unwrap(),
            Owner::Child(child),
        )
        .await
    }

    /// The caller must supply an exclusive, trusted transport to one Runtime.
    pub async fn connect<R, W>(read: R, write: W) -> Result<Arc<Self>>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::attach(read, write, Owner::External).await
    }

    async fn attach<R, W>(mut read: R, write: W, owner: Owner) -> Result<Arc<Self>>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (writer, outgoing) = mpsc::channel(MAX_PENDING + MAX_WAITS);
        let transport = Arc::new(Transport {
            writer,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            stop: CancellationToken::new(),
            stopped: watch::channel(None).0,
        });
        let owned = transport.clone();
        let startup_guard = transport.stop.clone().drop_guard();
        tokio::spawn(async move {
            let reason = {
                let read = read_loop(&mut read, &owned);
                let write = write_loop(write, outgoing);
                let timer = async {
                    let mut interval = tokio::time::interval(Duration::from_millis(100));
                    loop {
                        interval.tick().await;
                        if owned
                            .pending
                            .lock()
                            .unwrap()
                            .values()
                            .any(|p| p.deadline <= Instant::now())
                        {
                            break;
                        }
                    }
                };
                tokio::pin!(read, write, timer);
                tokio::select! { _ = owned.stop.cancelled() => "Runtime client was closed".to_owned(), result = &mut read => result, result = &mut write => result, _ = &mut timer => "Runtime request deadline exceeded".to_owned() }
            };
            owned.stop.cancel();
            for (_, pending) in owned.pending.lock().unwrap().drain() {
                let _ = pending.reply.send(Err(unavailable(&format!(
                    "{reason}; outcome may be UNKNOWN; do not replay"
                ))));
            }
            let result = match owner {
                Owner::External => Ok(()),
                #[cfg(target_os = "macos")]
                Owner::InheritedPipes => {
                    // connection.close proves cleanup. EOF additionally proves the
                    // Runtime released its private output after the starter exited.
                    match tokio::time::timeout(
                        Duration::from_secs(8),
                        tokio::io::copy(&mut read, &mut tokio::io::sink()),
                    )
                    .await
                    {
                        Ok(Ok(_)) => Ok(()),
                        _ => Err(Error::new(
                            ErrorCode::CleanupFailed,
                            "Runtime did not release its output pipe",
                        )),
                    }
                }
                Owner::Child(mut child) => {
                    match tokio::time::timeout(Duration::from_secs(8), child.wait()).await {
                        Ok(Ok(status)) if status.success() => Ok(()),
                        other => {
                            if other.is_err() {
                                let _ = child.kill().await;
                            }
                            Err(Error::new(
                                ErrorCode::CleanupFailed,
                                format!("Runtime did not confirm a clean shutdown: {other:?}"),
                            ))
                        }
                    }
                }
            };
            owned.stopped.send_replace(Some(result));
        });
        let initialized = rpc(
            &transport,
            "connection.open",
            json!({"protocolVersion":VERSION}),
        )
        .await
        .and_then(|value| {
            serde_json::from_value::<ConnectionInfo>(value)
                .map_err(|_| unavailable("invalid Runtime handshake"))
        });
        match initialized {
            Ok(info) if info.protocol_version == VERSION => {
                startup_guard.disarm();
                Ok(Arc::new(Self {
                    binding: Binding::Attached(transport),
                    info,
                    shutdown: OnceLock::new(),
                    admission_open: AtomicBool::new(true),
                }))
            }
            result => {
                transport.stop.cancel();
                let error = result
                    .err()
                    .unwrap_or_else(|| unavailable("Runtime version mismatch"));
                if let Err(cleanup) = wait_stopped(&transport).await {
                    return Err(Error::new(
                        ErrorCode::CleanupFailed,
                        format!("{error}; {cleanup}"),
                    ));
                }
                Err(error)
            }
        }
    }
    /// macOS can reject direct launches between locally built executables.
    /// The trusted starter exits immediately after passing the two private
    /// pipes and the optional service lease to Runtime. No relay stays alive.
    pub fn deployment_command(binary: &Path) -> Command {
        #[cfg(target_os = "macos")]
        {
            let mut cmd = Command::new("/usr/bin/python3");
            cmd.args([
                "-I",
                "-S",
                "-c",
                r#"import subprocess,sys
argv=sys.argv[1:]
fds=(int(argv[argv.index('--service-lease-fd')+1]),) if '--service-lease-fd' in argv else ()
subprocess.Popen(argv, pass_fds=fds, start_new_session=True)"#,
            ])
            .arg(binary);
            cmd
        }
        #[cfg(not(target_os = "macos"))]
        Command::new(binary)
    }
    /// Reserve operation identities before admitting effects. One owned startup
    /// survives cancellation of its first waiter and is never replayed.
    pub fn deferred(mut command: Command, capabilities: Value) -> Arc<Self> {
        let epoch = uuid::Uuid::new_v4().to_string();
        let root = uuid::Uuid::new_v4().to_string();
        command
            .env("AREAL_RUNTIME_EPOCH", &epoch)
            .env("AREAL_RUNTIME_ROOT", &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        Arc::new(Self {
            binding: Binding::Deferred {
                command: Mutex::new(Some(Box::new(command))),
                startup: OnceLock::new(),
                active: Default::default(),
            },
            info: ConnectionInfo {
                protocol_version: VERSION.into(),
                root_scope_id: format!("{epoch}:scope:{root}"),
                runtime_epoch: epoch,
                connection_id: String::new(),
                capabilities,
            },
            shutdown: OnceLock::new(),
            admission_open: AtomicBool::new(true),
        })
    }
    pub fn dormant(&self) -> bool {
        matches!(&self.binding, Binding::Deferred {startup,..} if startup.get().is_none())
    }
    pub fn info(&self) -> &ConnectionInfo {
        if let Binding::Deferred { active, .. } = &self.binding
            && let Some(client) = active.get()
        {
            return &client.info;
        }
        &self.info
    }
    pub fn is_closed(&self) -> bool {
        match &self.binding {
            Binding::Attached(t) => t.stop.is_cancelled(),
            Binding::Deferred {
                active, startup, ..
            } => {
                self.shutdown.get().is_some()
                    || active.get().is_some_and(|c| c.is_closed())
                    || startup.get().is_some_and(|rx| {
                        rx.as_ref()
                            .is_none_or(|rx| matches!(&*rx.borrow(), Some(Err(_))))
                    })
            }
        }
    }
    async fn transport(&self) -> Result<Arc<Transport>> {
        match &self.binding {
            Binding::Attached(t) => Ok(t.clone()),
            Binding::Deferred {
                command,
                startup,
                active,
            } => {
                let mut ready = startup
                    .get_or_init(|| {
                        let (tx, rx) = watch::channel(None);
                        let command = command.lock().unwrap().take();
                        let expected = self.info.clone();
                        let active = active.clone();
                        tokio::spawn(async move {
                            let result = async {
                                let mut child = command
                                    .ok_or_else(|| unavailable("Runtime closed"))?
                                    .spawn()
                                    .map_err(|_| unavailable("cannot launch Runtime"))?;
                                let read = child.stdout.take().unwrap();
                                let write = child.stdin.take().unwrap();
                                #[cfg(target_os = "macos")]
                                let owner = {
                                    let status = child
                                        .wait()
                                        .await
                                        .map_err(|_| unavailable("Runtime starter lost"))?;
                                    if !status.success() {
                                        return Err(unavailable("Runtime starter failed"));
                                    }
                                    Owner::InheritedPipes
                                };
                                #[cfg(not(target_os = "macos"))]
                                let owner = Owner::Child(child);
                                let client = Self::attach(read, write, owner).await?;
                                if client.info.runtime_epoch != expected.runtime_epoch
                                    || client.info.root_scope_id != expected.root_scope_id
                                {
                                    client.close_attached().await?;
                                    return Err(unavailable("Runtime identity mismatch"));
                                }
                                let required = &expected.capabilities;
                                let actual = &client.info.capabilities;
                                if [
                                    "restrictedScopeIsolation",
                                    "sandbox",
                                    "fullAccess",
                                    "rootNetwork",
                                ]
                                .iter()
                                .any(|key| required[*key] != actual[*key])
                                    || required["filesystem"].as_object().is_some_and(|fields| {
                                        fields.iter().any(|(name, value)| {
                                            actual["filesystem"][name] != *value
                                        })
                                    })
                                {
                                    client.close_attached().await?;
                                    return Err(unavailable(
                                        "Runtime deployment capabilities do not match",
                                    ));
                                }
                                let _ = active.set(client.clone());
                                Ok(client)
                            }
                            .await;
                            tx.send_replace(Some(result));
                        });
                        Some(rx)
                    })
                    .clone()
                    .ok_or_else(|| unavailable("Runtime closed"))?;
                let client = ready
                    .wait_for(Option::is_some)
                    .await
                    .map_err(|_| unavailable("Runtime startup lost"))?
                    .clone()
                    .unwrap()?;
                let Binding::Attached(t) = &client.binding else {
                    unreachable!()
                };
                Ok(t.clone())
            }
        }
    }
    pub fn admission_open(&self) -> bool {
        !self.is_closed() && self.admission_open.load(Ordering::Acquire)
    }
    pub fn operation_id(&self) -> String {
        format!("{}:op:{}", self.info.runtime_epoch, uuid::Uuid::new_v4())
    }
    pub async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: P,
    ) -> Result<R> {
        let params = serde_json::to_value(params)
            .map_err(|_| Error::new(ErrorCode::InvalidArgument, "invalid RPC arguments"))?;
        let mut timeout = rpc_timeout(method);
        if matches!(
            method,
            "fs.execute" | "process.start" | "process.startQueued" | "process.wait"
        ) && let Some(wall) = self.info.capabilities["processLimits"]["wallTimeMs"].as_u64()
        {
            // A queued write/start and process.wait can last the full process
            // lifetime. The transport must not fence a valid long command.
            timeout = timeout.max(Duration::from_millis(wall).saturating_add(TIMEOUT));
        }
        let transport = self.transport().await?;
        let result = rpc_timed(&transport, method, params, timeout).await?;
        serde_json::from_value(result).map_err(|_| {
            transport.stop.cancel();
            unavailable("Runtime response violates its contract")
        })
    }
    pub async fn create_participant_scope(
        &self,
        request: CreateParticipantScope,
    ) -> Result<ScopeInfo> {
        self.call("scope.createParticipant", request).await
    }

    pub async fn check_scope(&self, request: CheckScope) -> Result<ScopeCheck> {
        if !self.info.capabilities["methods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|method| method == "scope.check"))
        {
            return Err(Error::new(
                ErrorCode::Unsupported,
                "attached Runtime does not advertise scope.check; upgrade the complete Runtime bundle before starting children",
            ));
        }
        self.call("scope.check", request).await
    }
    pub async fn create_owned_scope(
        &self,
        source: ScopeSource,
        request: CreateScope,
    ) -> Result<ScopeInfo> {
        if self.info.capabilities["scopeSource"] != true {
            return self.create_scope(request).await;
        }
        let mut params = json!(request);
        params["source"] = json!(source);
        self.call("scope.create", params).await
    }
    pub async fn create_scope(&self, request: CreateScope) -> Result<ScopeInfo> {
        self.call("scope.create", request).await
    }
    pub async fn close_scope(&self, scope: &str) -> Result<ScopeInfo> {
        let _: ScopeInfo = self.call("scope.revoke", json!({"scopeId":scope})).await?;
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            match self
                .call("scope.waitClosed", json!({"scopeId":scope}))
                .await
            {
                Err(error)
                    if error.code == ErrorCode::ResourceExhausted && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(25)).await
                }
                result => return result,
            }
        }
    }
    pub async fn start(&self, request: StartProcess) -> Result<ProcessRef> {
        self.call("process.start", request).await
    }
    /// 可选排队能力按握手协商；旧 Runtime 维持原准入行为，不失败后重放。
    pub async fn start_queued(&self, request: StartProcess) -> Result<ProcessRef> {
        let method = if self.info.capabilities["methods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|method| method == "process.startQueued"))
        {
            "process.startQueued"
        } else {
            "process.start"
        };
        self.call(method, request).await
    }
    pub async fn output(&self, request: ReadOutput) -> Result<OutputPage> {
        self.call("output.read", request).await
    }
    pub async fn wait(&self, process: &str) -> Result<ProcessInfo> {
        self.call("process.wait", json!({"processId":process}))
            .await
    }
    pub async fn process(&self, process: &str) -> Result<ProcessInfo> {
        self.call("process.get", json!({"processId":process})).await
    }
    pub async fn terminate(&self, process: &str) -> Result<()> {
        let _: Value = self
            .call("process.terminate", json!({"processId":process}))
            .await?;
        Ok(())
    }
    pub async fn filesystem(&self, request: FileRequest) -> Result<Value> {
        self.call("fs.execute", request).await
    }
    pub async fn write(&self, request: ProcessInput) -> Result<Value> {
        self.call("process.write", request).await
    }
    pub async fn status(&self) -> Result<Value> {
        // 健康读取超时只放弃本次观察；保留原请求关联，迟到响应不应封闭其他执行。
        let status = tokio::time::timeout(
            Duration::from_secs(3),
            self.call::<_, Value>("runtime.status", json!({})),
        )
        .await
        .map_err(|_| unavailable("Runtime health query timed out; cleanup is not confirmed"))??;
        if let Some(open) = status["admissionOpen"].as_bool() {
            self.admission_open.store(open, Ordering::Release);
        }
        Ok(status)
    }
    pub async fn resize(&self, request: ResizeProcess) -> Result<Value> {
        self.call("process.resize", request).await
    }
    pub async fn close_stdin(&self, request: CloseStdin) -> Result<Value> {
        self.call("process.closeStdin", request).await
    }
    pub async fn shutdown(&self) -> Result<()> {
        if let Binding::Deferred {
            command, startup, ..
        } = &self.binding
            && startup
                .get_or_init(|| {
                    command.lock().unwrap().take();
                    None
                })
                .is_none()
        {
            self.admission_open.store(false, Ordering::Release);
            return Ok(());
        }
        self.close_transport(self.transport().await?).await
    }

    async fn close_attached(&self) -> Result<()> {
        let Binding::Attached(transport) = &self.binding else {
            return Err(unavailable("no attached Runtime"));
        };
        self.close_transport(transport.clone()).await
    }

    async fn close_transport(&self, transport: Arc<Transport>) -> Result<()> {
        // Own the close operation independently of any caller waiting for it.
        // An unexpected EOF is not evidence that the Runtime cleaned up.
        let mut done = self
            .shutdown
            .get_or_init(|| {
                let (done, received) = watch::channel(None);
                let transport = transport.clone();
                tokio::spawn(async move {
                    let closed = if transport.stop.is_cancelled() {
                        Err(unavailable(
                            "Runtime disconnected without a cleanup acknowledgement",
                        ))
                    } else {
                        rpc(&transport, "connection.close", json!({}))
                            .await
                            .and_then(|result| {
                                if result["closed"] == true {
                                    Ok(())
                                } else {
                                    Err(unavailable(
                                        "Runtime returned an invalid cleanup acknowledgement",
                                    ))
                                }
                            })
                    };
                    transport.stop.cancel();
                    let stopped = wait_stopped(&transport).await;
                    done.send_replace(Some(stopped.and(closed)));
                });
                received
            })
            .clone();
        loop {
            if let Some(result) = done.borrow().clone() {
                return result;
            }
            done.changed()
                .await
                .map_err(|_| unavailable("Runtime shutdown task lost"))?;
        }
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        if let Binding::Attached(transport) = &self.binding {
            transport.stop.cancel();
        }
    }
}

fn unavailable(message: &str) -> Error {
    Error::new(ErrorCode::Unavailable, message)
}
async fn wait_stopped(transport: &Transport) -> Result<()> {
    let mut done = transport.stopped.subscribe();
    loop {
        if let Some(result) = done.borrow().clone() {
            return result;
        }
        done.changed()
            .await
            .map_err(|_| unavailable("Runtime shutdown acknowledgement lost"))?;
    }
}
async fn rpc(transport: &Transport, method: &str, params: Value) -> Result<Value> {
    rpc_timed(transport, method, params, rpc_timeout(method)).await
}
fn rpc_timeout(method: &str) -> Duration {
    if matches!(
        method,
        "fs.execute" | "process.start" | "process.startQueued" | "process.wait" | "output.read"
    ) {
        TIMEOUT
    } else {
        Duration::from_secs(12)
    }
}
async fn rpc_timed(
    transport: &Transport,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value> {
    let deadline = Instant::now().checked_add(timeout).ok_or_else(|| {
        Error::new(
            ErrorCode::InvalidArgument,
            "Runtime deadline exceeds clock range",
        )
    })?;
    let id = transport.next.fetch_add(1, Ordering::Relaxed);
    let mut bytes = serde_json::to_vec(&json!({"id":id,"method":method,"params":params})).unwrap();
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            "Runtime request exceeds frame limit",
        ));
    }
    bytes.push(b'\n');
    let (reply, received) = oneshot::channel();
    {
        let mut pending = transport.pending.lock().unwrap();
        if transport.stop.is_cancelled() {
            return Err(unavailable("Runtime is closed"));
        }
        // 等待方取消后仍须保留请求关联。被动等待独立计数，不能耗尽执行或控制额度。
        let process_wait = method == "process.wait";
        let capacity = if process_wait {
            MAX_WAITS
        } else if matches!(
            method,
            "connection.open"
                | "connection.close"
                | "runtime.status"
                | "scope.check"
                | "scope.get"
                | "scope.revoke"
                | "owner.revoke"
                | "process.terminate"
        ) {
            MAX_PENDING
        } else {
            MAX_WORK
        };
        if pending
            .values()
            .filter(|p| p.process_wait == process_wait)
            .count()
            >= capacity
        {
            return Err(Error::new(
                ErrorCode::ResourceExhausted,
                "Runtime client RPC capacity reached",
            ));
        }
        pending.insert(
            id,
            Pending {
                process_wait,
                reply,
                deadline,
            },
        );
        if transport.writer.try_send(bytes).is_err() {
            pending.remove(&id);
            return Err(unavailable("Runtime request was not queued"));
        }
    }
    received
        .await
        .map_err(|_| unavailable("Runtime response lost; do not replay"))?
}
async fn read_loop<R: AsyncRead + Unpin>(read: R, transport: &Transport) -> String {
    let mut lines = FramedRead::new(read, LinesCodec::new_with_max_length(MAX_FRAME_BYTES));
    while let Some(line) = lines.next().await {
        let line = match line {
            Ok(line) => line,
            Err(error) => return format!("Runtime response read failed: {error}"),
        };
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            return "Runtime returned invalid JSON".into();
        };
        let Some(id) = value["id"].as_u64() else {
            return "Runtime returned an invalid response ID".into();
        };
        if value.get("result").is_some() == value.get("error").is_some() {
            return "Runtime must return exactly one result or error".into();
        }
        let result = if let Some(error) = value.get("error") {
            let Ok(error) = serde_json::from_value::<Error>(error.clone()) else {
                return "Runtime returned an invalid error".into();
            };
            Err(error)
        } else {
            Ok(value["result"].clone())
        };
        let Some(pending) = transport.pending.lock().unwrap().remove(&id) else {
            return "Runtime returned an unknown response ID".into();
        };
        let _ = pending.reply.send(result);
    }
    "Runtime closed its response pipe".into()
}
async fn write_loop<W: AsyncWrite + Unpin>(
    mut write: W,
    mut outgoing: mpsc::Receiver<Vec<u8>>,
) -> String {
    while let Some(bytes) = outgoing.recv().await {
        if let Err(error) = write.write_all(&bytes).await {
            return format!("Runtime request write failed: {error}");
        }
        if let Err(error) = write.flush().await {
            return format!("Runtime request flush failed: {error}");
        }
    }
    "Runtime request queue was closed".into()
}
