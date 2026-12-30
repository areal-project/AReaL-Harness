//! 仅在 Core 原子确认空闲后轮换执行 epoch；保留宿主身份、实例锁和持久历史。
use super::*;

/// 空闲轮换巡检周期；独立于日志截断定时，避免高频短连接探测打扰 Core。
pub(super) const CHECK_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Rotation {
    disabled: bool,
    pending: Option<Journal>,
}

/// 自动与显式轮换共用此判据，缺少必要证据时拒绝。
fn rotation_idle(status: &Value) -> bool {
    status["runtime"]["admissionOpen"] == true
        && status["runtime"]["recovery"].is_null()
        && status["runtime"]["activeProcesses"] == 0
        && status["activeTurns"].as_array().is_some_and(Vec::is_empty)
        && status["capacity"]["activeTurns"] == 0
        && status["unresolvedTools"]
            .as_array()
            .is_some_and(Vec::is_empty)
        && status["lifecycle"]["version"] == 1
        && status["lifecycle"]["admission"] == "open"
        && status["lifecycle"]["ifIdle"]["allowed"] == true
        && status["lifecycle"]["settled"]["allowed"] == true
}

pub(super) fn eligible(status: &Value) -> bool {
    status["runtime"]["rotationRecommended"] == true && rotation_idle(status)
}

async fn admit(service: &Service, shutdown: &CancellationToken) -> Option<Value> {
    // 未收到成功回执时不能推断准入关闭权；宿主退出也不能被维护 RPC 长时间阻塞。
    tokio::select! {
        biased;
        _ = shutdown.cancelled() => None,
        result = timeout(Duration::from_secs(3), rpc(service, "areal/server/drain",
            json!({"strategy":"runtimeRotation","timeoutMs":0}))) => result.ok()?.ok(),
    }
}

pub(super) async fn probe_status(
    service_slot: Arc<Mutex<Service>>,
    stopping_slot: Arc<Mutex<StopState>>,
    shutdown: CancellationToken,
) -> Option<(Service, Value)> {
    // 探测阶段分步读取并立即释放单把锁，既不与 control() 形成反向加锁死锁，也不在慢 RPC 期间阻塞状态查询。
    if shutdown.is_cancelled() || stopping_slot.lock().await.stopping {
        return None;
    }
    let snapshot = service_slot.lock().await.clone();
    if shutdown.is_cancelled() {
        return None;
    }
    // 观察失败不证明容量或清理状态；保留原实例，下一轮重新观察。
    let status = timeout(
        Duration::from_secs(3),
        rpc(&snapshot, "areal/server/status", json!({})),
    )
    .await
    .ok()?
    .ok()?;
    Some((snapshot, status))
}

pub(super) struct Explicit {
    pub command: areal_protocol::service::RuntimeDrain,
    pub socket: UnixStream,
}

pub(super) enum Trigger {
    Automatic(Service, Value),
    Explicit(Explicit),
}

struct Journal {
    path: PathBuf,
    record: Value,
}
impl Journal {
    fn save(&mut self, state: &str, status: Option<&Value>) -> Result<()> {
        let receipt = &mut self.record["receipt"];
        receipt["state"] = json!(state);
        if let Some(status) = status {
            if state == "blocked" {
                let count = |v: &Value| v.as_array().map_or(0, Vec::len);
                receipt["blockedCounts"] = json!({
                    "activeTurns":count(&status["activeTurns"]).max(status["capacity"]["activeTurns"].as_u64().unwrap_or(0) as usize),
                    "activeProcesses":status["runtime"]["activeProcesses"].as_u64().unwrap_or(0),
                    "unresolvedTools":count(&status["unresolvedTools"]),
                    "resources":count(&status["resources"]),
                    "idleReasons":count(&status["lifecycle"]["ifIdle"]["reasons"])
                });
            } else if state == "completed" {
                receipt["newRuntimeEpoch"] = status["runtime"]["runtimeEpoch"].clone();
                receipt["cleanupConfirmed"] = json!(true);
            }
        }
        storage::write(&self.path, &self.record)
    }
}

impl Explicit {
    async fn send(&mut self, response: Response) -> Result<()> {
        let mut bytes = serde_json::to_vec(&response)?;
        bytes.push(b'\n');
        timeout(Duration::from_secs(2), self.socket.write_all(&bytes)).await??;
        Ok(())
    }
    async fn prepare(
        mut self,
        service: &Service,
        directory: &std::path::Path,
        stopping: &StopState,
        shutdown: &CancellationToken,
    ) -> Result<Option<(Value, Journal)>> {
        if stopping.stopping
            || shutdown.is_cancelled()
            || !matches!(
                storage::has_admitted_stop_receipt(directory, &service.identity),
                Ok(false)
            )
        {
            return Ok(None);
        }
        let Some((status, mut journal)) = (tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Ok(None),
            result = self.preflight(service,directory) => result?,
        }) else {
            return Ok(None);
        };
        // Ready 后只有确认字节允许派发；断连、停机和超时均留下未派发凭据。
        let confirmed = tokio::select! {
            biased;
            _ = shutdown.cancelled() => false,
            result = async {
                self.send(Response::RuntimeDrainReady).await?;
                Ok::<_,anyhow::Error>(timeout(Duration::from_secs(3), self.socket.read_u8()).await??)
            } => matches!(result, Ok(b'1')),
        };
        if !confirmed {
            journal.record["evidence"] = json!({"dispatch":"notDispatched"});
            journal.save("blocked", Some(&status))?;
            return Ok(None);
        }
        journal.save("acceptedPending", None)?;
        Ok(Some((status, journal)))
    }

    async fn preflight(
        &mut self,
        service: &Service,
        directory: &std::path::Path,
    ) -> Result<Option<(Value, Journal)>> {
        use areal_protocol::service::Owner;
        let c = &self.command;
        let rejected = |code: &str| Response::RuntimeDrainRejected { code: code.into() };
        let path = storage::rotation_path(directory, &c.request_id);
        ensure!(
            uuid::Uuid::parse_str(&c.request_id).is_ok()
                && !c.project_id.is_empty()
                && (1..=60000).contains(&c.timeout_ms),
            "invalid maintenance request"
        );
        let Some(Owner::Host {
            host_id,
            generation,
        }) = &service.owner
        else {
            bail!("Host ownership required")
        };
        if host_id != &c.host_id {
            bail!("Host identity mismatch");
        }
        if let Some(old) = storage::read_optional::<Value>(&path)? {
            let response = if old["digest"] == c.digest && old["receipt"]["hostId"] == *host_id {
                rejected("alreadyRecorded")
            } else {
                rejected("requestConflict")
            };
            self.send(response).await?;
            return Ok(None);
        }
        if generation != &c.host_generation
            || service.identity.generation != c.expected_service_generation
        {
            self.send(rejected("generationMismatch")).await?;
            return Ok(None);
        }
        let status = timeout(
            Duration::from_secs(3),
            rpc(service, "areal/server/status", json!({})),
        )
        .await??;
        if status["runtime"]["runtimeEpoch"] != c.expected_runtime_epoch
            || c.expected_runtime_epoch.is_empty()
        {
            self.send(rejected("generationMismatch")).await?;
            return Ok(None);
        }
        let journal = Journal {
            path,
            record: json!({"digest":c.digest,"receipt":{
                "version":VERSION,"method":"project.runtimeDrain","requestId":c.request_id,"projectId":c.project_id,
                "hostId":host_id,"generation":generation,"serviceId":service.identity.service_id,
                "serviceGeneration":service.identity.generation,"previousRuntimeEpoch":c.expected_runtime_epoch,
                "strategy":"ifIdle","cleanupConfirmed":false
            }}),
        };
        Ok(Some((status, journal)))
    }
}

fn replacement_open(status: &Value, previous: &Value) -> bool {
    status["runtime"]["admissionOpen"] == true
        && status["runtime"]["runtimeEpoch"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && previous != s)
}

impl Rotation {
    pub(super) fn should_probe(&self) -> bool {
        !self.disabled || self.pending.is_some()
    }

    // 只有成功回收旧子进程、确认 Store 释放并发布新服务后才会挂起读回。
    fn settle_replacement(&mut self, service: &Service, status: &Value) {
        let Some(journal) = self.pending.as_mut() else {
            return;
        };
        let receipt = &journal.record["receipt"];
        if receipt["serviceId"] == service.identity.service_id
            && receipt["serviceGeneration"] == service.identity.generation
            && replacement_open(status, &receipt["previousRuntimeEpoch"])
            && journal.save("completed", Some(status)).is_ok()
        {
            self.pending = None;
            self.disabled = status["runtime"]["rotationRecommended"] == true;
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "换代需同时持有原子进程、服务槽和停机状态"
    )]
    pub(super) async fn execute(
        &mut self,
        spec: &LaunchSpec,
        launch: LaunchContext<'_>,
        service_slot: &Arc<Mutex<Service>>,
        stopping_slot: &Arc<Mutex<StopState>>,
        child: &mut Child,
        shutdown: &CancellationToken,
        trigger: Trigger,
    ) -> Result<()> {
        let mut service = service_slot.lock().await;
        let stopping = stopping_slot.lock().await;
        let directory = spec.directory()?;
        let (status, mut journal) = match trigger {
            Trigger::Automatic(snapshot, status) => {
                // 自动探测可能跨过一次显式轮换，服务代际在轮换后保持不变。
                if snapshot.identity != service.identity
                    || snapshot.core_pid != service.core_pid
                    || snapshot.endpoint != service.endpoint
                {
                    return Ok(());
                }
                if self.pending.is_some() {
                    self.settle_replacement(&service, &status);
                    return Ok(());
                }
                if self.disabled || !eligible(&status) {
                    return Ok(());
                }
                (status, None)
            }
            Trigger::Explicit(request) => {
                if self.pending.is_some() {
                    return Ok(());
                }
                let Ok(Some((status, journal))) = request
                    .prepare(&service, &directory, &stopping, shutdown)
                    .await
                else {
                    return Ok(());
                };
                (status, Some(journal))
            }
        };
        let mut record = |state: &str, status: Option<&Value>| -> Result<()> {
            if let Some(journal) = journal.as_mut() {
                journal.save(state, status)?;
            }
            Ok(())
        };
        let fresh = LaunchSpec::in_bin(&spec.args, spec.bin_dir.clone())
            .ok()
            .filter(|fresh| {
                fresh.fingerprint == spec.fingerprint
                    && fresh.service_id == spec.service_id
                    && status["configuration"]["modelRevision"].as_str()
                        == fresh.components.get("model").map(String::as_str)
                    && !status["configuration"]["error"].is_string()
            });
        let Some(mut fresh) = fresh.filter(|_| {
            !stopping.stopping
                && !shutdown.is_cancelled()
                && matches!(
                    storage::has_admitted_stop_receipt(&directory, &service.identity),
                    Ok(false)
                )
                && rotation_idle(&status)
        }) else {
            let _ = record("blocked", Some(&status));
            return Ok(());
        };
        fresh.owner = spec.owner.clone();
        if record("admissionUnknown", None).is_err() {
            return Ok(());
        }
        let Some(drained) = admit(&service, shutdown).await else {
            return Ok(());
        };
        if drained["draining"] != true {
            if drained["draining"] == false && drained["lifecycle"]["admission"] == "open" {
                let _ = record("blocked", Some(&drained));
            }
            return Ok(());
        }
        // 即使后续记账失败也必须完成原代清理，不能把关闭准入当作成功。
        let _ = record("settlementIncomplete", None);
        ensure!(
            drained["lifecycle"]["ifIdle"]["allowed"] == true
                && drained["lifecycle"]["admission"] == "draining"
                && drained["lifecycle"]["settled"]["allowed"] == true
                && drained["restartSafe"] == true
                && drained["runtime"]["runtimeEpoch"] == status["runtime"]["runtimeEpoch"],
            "Runtime rotation admission or settlement is unconfirmed"
        );
        finish(child, ExitExpectation::RequireSuccess).await?;
        ensure!(
            storage::store_available(&service.identity.data_dir)?,
            "previous Core still owns the store after rotation cleanup"
        );
        if shutdown.is_cancelled() {
            return Ok(());
        }
        *child = start_launcher(&fresh, launch).await?;
        let next = wait_ready(&fresh, &service.identity, launch.ready, child, shutdown).await?;
        storage::write(&directory.join("components.json"), &fresh.components)?;
        storage::write(&directory.join("service.json"), &next)?;
        *service = next;
        self.disabled = true;
        self.pending = journal;
        if let Ok(Ok(next)) = timeout(
            Duration::from_secs(3),
            rpc(&service, "areal/server/status", json!({})),
        )
        .await
            && replacement_open(&next, &status["runtime"]["runtimeEpoch"])
        {
            if self.pending.is_some() {
                self.settle_replacement(&service, &next);
            } else {
                self.disabled = next["runtime"]["rotationRecommended"] == true;
            }
        }
        Ok(())
    }
}

#[test]
fn explicit_and_automatic_rotation_require_all_idle_proofs() {
    let idle = json!({"runtime":{"rotationRecommended":true,"admissionOpen":true,"activeProcesses":0,"runtimeEpoch":"old"},"lifecycle":{"version":1,"admission":"open","ifIdle":{"allowed":true},"settled":{"allowed":true}},"unresolvedTools":[],"activeTurns":[],"capacity":{"activeTurns":0}});
    assert!(eligible(&idle));
    for (path, value) in [
        ("/activeTurns", json!(["turn"])),
        ("/capacity/activeTurns", json!(1)),
        ("/unresolvedTools", json!([{}])),
        ("/unresolvedTools", json!(0)),
        ("/runtime/activeProcesses", json!(1)),
        ("/lifecycle/ifIdle/allowed", json!(false)),
    ] {
        let mut busy = idle.clone();
        *busy.pointer_mut(path).unwrap() = value;
        assert!(!eligible(&busy));
        assert!(!rotation_idle(&busy));
    }
    assert!(!replacement_open(&idle, &json!("old")));
    let mut next = idle;
    next["runtime"]["runtimeEpoch"] = json!("new");
    assert!(replacement_open(&next, &json!("old")));
    next["runtime"]["admissionOpen"] = json!(false);
    assert!(!replacement_open(&next, &json!("old")));
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};

    async fn fixture() -> (tempfile::TempDir, Service, tokio::net::TcpListener) {
        let directory = tempfile::tempdir().unwrap();
        let auth = directory.path().join("auth.json");
        storage::write(
            &auth,
            &json!({"version":1,"principals":[{
                "id":"fixture", "token":"fixture-token", "permissions":["manage"]
            }]}),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = Service {
            identity: Identity {
                protocol_version: VERSION,
                service_id: "fixture".into(),
                generation: "fixture".into(),
                workspace: directory.path().into(),
                data_dir: directory.path().into(),
                config_fingerprint: "fixture".into(),
            },
            owner: Some(areal_protocol::service::Owner::Host {
                host_id: "host".into(),
                generation: "host-generation".into(),
            }),
            endpoint: format!("ws://{}", listener.local_addr().unwrap()),
            web_url: String::new(),
            auth_file: auth,
            log_file: directory.path().join("host.log"),
            host_pid: 1,
            core_pid: 2,
            state: State::Ready,
        };
        (directory, service, listener)
    }

    fn explicit() -> (Explicit, UnixStream) {
        let (socket, client) = UnixStream::pair().unwrap();
        let command = serde_json::from_value(json!({
            "requestId":uuid::Uuid::new_v4().to_string(),"projectId":"project","hostId":"host",
            "hostGeneration":"host-generation","expectedServiceGeneration":"fixture",
            "expectedRuntimeEpoch":"old","strategy":"ifIdle","timeoutMs":1000,"digest":"digest"
        }))
        .unwrap();
        (Explicit { socket, command }, client)
    }

    #[tokio::test]
    async fn disconnect_after_ready_records_non_dispatch() {
        let (directory, service, listener) = fixture().await;
        let (request, client) = explicit();
        let path = storage::rotation_path(directory.path(), &request.command.request_id);
        let peer = async {
            let mut socket = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            for method in ["initialize", "initialized", "areal/server/status"] {
                let message = socket.next().await.unwrap().unwrap();
                let message: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                assert_eq!(message["method"], method);
                if method == "initialized" {
                    continue;
                }
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        json!({"id":message["id"],"result":{"runtime":{"runtimeEpoch":"old"}}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            }
            let mut reader = BufReader::new(client);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap()["result"],
                "runtimeDrainReady"
            );
            storage::write(
                &directory.path().join("host-admission.json"),
                &json!({"state":"acceptedPending"}),
            )
            .unwrap();
            drop(reader);
        };
        let shutdown = CancellationToken::new();
        let stopping = StopState::default();
        let (result, ()) = tokio::join!(
            request.prepare(&service, directory.path(), &stopping, &shutdown),
            peer
        );
        assert!(result.unwrap().is_none());
        let evidence: Value = storage::read(&path).unwrap();
        assert_eq!(evidence["receipt"]["state"], "blocked");
        assert_eq!(evidence["evidence"]["dispatch"], "notDispatched");
    }

    #[tokio::test]
    async fn stopping_or_unknown_stop_log_prevents_prepare_io() {
        let (directory, service, listener) = fixture().await;
        let shutdown = CancellationToken::new();
        for stopping in [true, false] {
            if !stopping {
                let log = directory.path().join("operations");
                storage::private_dir(&log).unwrap();
                std::fs::write(log.join("broken.json"), b"{").unwrap();
            }
            let (request, mut client) = explicit();
            let state = StopState {
                stopping,
                ..Default::default()
            };
            let result = tokio::select! {
                result=request.prepare(&service,directory.path(),&state,&shutdown)=>result.unwrap(),
                _=listener.accept()=>panic!("unexpected status RPC"),
            };
            assert!(result.is_none());
            assert_eq!(client.read(&mut [0; 1]).await.unwrap(), 0);
        }
    }

    #[tokio::test]
    async fn shutdown_interrupts_prepare_status() {
        let (directory, service, listener) = fixture().await;
        let (request, mut client) = explicit();
        let shutdown = CancellationToken::new();
        let state = StopState::default();
        let stop = async {
            let (_socket, _) = listener.accept().await.unwrap();
            shutdown.cancel();
            assert_eq!(client.read(&mut [0; 1]).await.unwrap(), 0);
        };
        let (result, ()) = timeout(Duration::from_secs(1), async {
            tokio::join!(
                request.prepare(&service, directory.path(), &state, &shutdown),
                stop
            )
        })
        .await
        .unwrap();
        assert!(result.unwrap().is_none());
    }

    #[tokio::test]
    async fn late_readback_requires_same_service_and_open_new_epoch() {
        let (directory, service, _listener) = fixture().await;
        let path = directory.path().join("rotation.json");
        let mut journal = Journal {
            path: path.clone(),
            record: json!({"receipt":{
                "serviceId":"fixture","serviceGeneration":"fixture","previousRuntimeEpoch":"old","cleanupConfirmed":false
            }}),
        };
        journal.save("settlementIncomplete", None).unwrap();
        let mut rotation = Rotation {
            disabled: true,
            pending: Some(journal),
        };
        assert!(rotation.should_probe());
        let open = json!({"runtime":{"runtimeEpoch":"new","admissionOpen":true}});
        let mut other = service.clone();
        other.identity.generation = "other".into();
        rotation.settle_replacement(&other, &open);
        rotation.settle_replacement(
            &service,
            &json!({"runtime":{"runtimeEpoch":"new","admissionOpen":false}}),
        );
        rotation.settle_replacement(
            &service,
            &json!({"runtime":{"runtimeEpoch":"old","admissionOpen":true}}),
        );
        assert_eq!(
            storage::read::<Value>(&path).unwrap()["receipt"]["state"],
            "settlementIncomplete"
        );
        rotation.settle_replacement(&service, &open);
        let receipt = &storage::read::<Value>(&path).unwrap()["receipt"];
        assert_eq!(receipt["state"], "completed");
        assert_eq!(receipt["newRuntimeEpoch"], "new");
        assert_eq!(receipt["cleanupConfirmed"], true);
        assert!(rotation.pending.is_none());
    }

    async fn stalled_admission(cancel: bool) {
        let (_directory, service, listener) = fixture().await;
        let (sent, entered) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            while let Some(Ok(message)) = socket.next().await {
                let Ok(text) = message.to_text() else {
                    continue;
                };
                let request: Value = serde_json::from_str(text).unwrap();
                if request["method"] == "initialize" {
                    socket
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            json!({"id":request["id"],"result":{}}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                } else if request["method"] == "areal/server/drain" {
                    assert_eq!(
                        request["params"],
                        json!({"strategy":"runtimeRotation","timeoutMs":0})
                    );
                    sent.send(()).unwrap();
                    // 请求已经到达，但受理结果未知；不通过丢响应伪造未受理。
                    std::future::pending::<()>().await;
                    break;
                }
            }
        });
        let shutdown = CancellationToken::new();
        let request_shutdown = shutdown.clone();
        let operation = tokio::spawn(async move { admit(&service, &request_shutdown).await });
        timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
        assert!(!operation.is_finished());
        if cancel {
            shutdown.cancel();
            assert!(
                timeout(Duration::from_secs(1), operation)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_none()
            );
        } else {
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(3)).await;
            let result = operation.await.unwrap();
            tokio::time::resume();
            assert!(result.is_none());
        }
        peer.abort();
        let _ = peer.await;
    }

    #[tokio::test]
    async fn stalled_rotation_admission_times_out_without_replacement_permission() {
        stalled_admission(false).await;
    }

    #[tokio::test]
    async fn shutdown_cancels_stalled_rotation_admission_without_replacement_permission() {
        stalled_admission(true).await;
    }

    #[tokio::test]
    async fn status_probe_does_not_hold_service_or_stopping_locks() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().join("workspace");
        let data_dir = directory.path().join("data");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();
        let auth = directory.path().join("auth.json");
        storage::write(
            &auth,
            &json!({"version":1,"principals":[{
                "id":"fixture", "token":"fixture-token", "permissions":["manage"]
            }]}),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = Service {
            identity: Identity {
                protocol_version: VERSION,
                service_id: "fixture".into(),
                generation: "fixture".into(),
                workspace: workspace.clone(),
                data_dir: data_dir.clone(),
                config_fingerprint: "fixture".into(),
            },
            owner: None,
            endpoint: format!("ws://{}", listener.local_addr().unwrap()),
            web_url: String::new(),
            auth_file: auth,
            log_file: directory.path().join("host.log"),
            host_pid: 1,
            core_pid: 2,
            state: State::Ready,
        };
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            let mut entered = Some(entered_tx);
            let mut release = Some(release_rx);
            while let Some(Ok(message)) = socket.next().await {
                let Ok(text) = message.to_text() else {
                    continue;
                };
                let request: Value = serde_json::from_str(text).unwrap();
                if request["method"] == "initialize" {
                    socket
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            json!({"id":request["id"],"result":{}}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                } else if request["method"] == "areal/server/status" {
                    if let Some(tx) = entered.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release.take() {
                        let _ = rx.await;
                    }
                    socket
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            json!({"id":request["id"],"result":{"runtime":{"rotationRecommended":false}}})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
            }
        });
        let service_slot = Arc::new(Mutex::new(service));
        let stopping_slot = Arc::new(Mutex::new(StopState::default()));
        let shutdown = CancellationToken::new();
        // 先持住 service 锁再启动 probe_status，确认 probe_status 不会持着 stopping 锁等待 service（无反向锁死锁）。
        let held_service = service_slot.lock().await;
        let task = tokio::spawn(probe_status(
            service_slot.clone(),
            stopping_slot.clone(),
            shutdown.clone(),
        ));
        tokio::task::yield_now().await;
        assert!(
            stopping_slot.try_lock().is_ok(),
            "probe_status must release stopping lock before acquiring service lock"
        );
        drop(held_service);
        timeout(Duration::from_secs(5), entered_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(
            service_slot.try_lock().is_ok(),
            "rotation status probe must not hold service lock while RPC is in flight"
        );
        assert!(
            stopping_slot.try_lock().is_ok(),
            "rotation status probe must not hold stopping lock while RPC is in flight"
        );
        // 在途探测挂起时，新的控制面 Status 请求必须立即完成而不被阻塞。
        let (server_sock, mut client_sock) = tokio::net::UnixStream::pair().unwrap();
        let ctrl_service = service_slot.clone();
        let ctrl_stopping = stopping_slot.clone();
        let ctrl_shutdown = shutdown.clone();
        let ctrl_task = tokio::spawn(async move {
            control(
                server_sock,
                &ctrl_service,
                ctrl_stopping,
                ctrl_shutdown,
                tokio::sync::mpsc::channel(1).0,
            )
            .await
        });
        let req = serde_json::to_vec(&Request::Status { version: VERSION }).unwrap();
        client_sock.write_all(&req).await.unwrap();
        client_sock.write_all(b"\n").await.unwrap();
        let mut line = String::new();
        timeout(
            Duration::from_millis(500),
            BufReader::new(&mut client_sock).read_line(&mut line),
        )
        .await
        .expect("control Status must not be blocked by in-flight rotation probe")
        .unwrap();
        let resp: Response = serde_json::from_str(&line).unwrap();
        assert!(matches!(resp, Response::Ok { .. }));
        drop(client_sock);
        let _ = ctrl_task.await;
        let _ = release_tx.send(());
        let observed = timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap();
        assert!(observed.is_some());
        peer.abort();
        let _ = peer.await;
    }
}
