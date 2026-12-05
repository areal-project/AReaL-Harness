//! 仅在 Core 原子确认空闲后轮换执行 epoch；保留宿主身份、实例锁和持久历史。
use super::*;

/// 空闲轮换巡检周期；独立于日志截断定时，避免高频短连接探测打扰 Core。
pub(super) const CHECK_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Rotation {
    disabled: bool,
}

pub(super) fn eligible(status: &Value) -> bool {
    status["runtime"]["rotationRecommended"] == true
        && status["runtime"]["admissionOpen"] == true
        && status["runtime"]["recovery"].is_null()
        && status["runtime"]["activeProcesses"] == 0
        && status["lifecycle"]["version"] == 1
        && status["lifecycle"]["admission"] == "open"
        && status["lifecycle"]["ifIdle"]["allowed"] == true
        && status["lifecycle"]["settled"]["allowed"] == true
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

impl Rotation {
    pub(super) fn is_disabled(&self) -> bool {
        self.disabled
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_if_eligible(
        &mut self,
        spec: &LaunchSpec,
        launch: LaunchContext<'_>,
        service_slot: &Arc<Mutex<Service>>,
        stopping_slot: &Arc<Mutex<StopState>>,
        child: &mut Child,
        shutdown: &CancellationToken,
        snapshot: &Service,
        status: &Value,
    ) -> Result<()> {
        if self.disabled || shutdown.is_cancelled() || !eligible(status) {
            return Ok(());
        }
        // 与 control() 保持一致的加锁顺序：先 service 后 stopping。
        let mut service = service_slot.lock().await;
        let stopping = stopping_slot.lock().await;
        if stopping.stopping || shutdown.is_cancelled() || service.identity != snapshot.identity {
            return Ok(());
        }
        if !matches!(
            storage::has_admitted_stop_receipt(&spec.directory()?, &service.identity),
            Ok(false)
        ) {
            return Ok(());
        }
        // 维护不得顺便升级二进制、放宽权限或应用待重启配置。模型已支持热更新，单独核对。
        let Ok(mut fresh) = LaunchSpec::in_bin(&spec.args, spec.bin_dir.clone()) else {
            return Ok(());
        };
        if fresh.fingerprint != spec.fingerprint
            || fresh.service_id != spec.service_id
            || status["configuration"]["modelRevision"].as_str()
                != fresh.components.get("model").map(String::as_str)
            || status["configuration"]["error"].is_string()
        {
            return Ok(());
        }
        fresh.owner = spec.owner.clone();
        if shutdown.is_cancelled() {
            return Ok(());
        }
        let Some(drained) = admit(&service, shutdown).await else {
            // 可能是并发显式 drain，或维护受理结果不明；两者都不能授权替代实例。
            return Ok(());
        };
        // 新工作可能赢得准入锁；Core 此时返回仍开放的状态，维护只推迟，不取消它。
        if drained["draining"] != true {
            return Ok(());
        }
        ensure!(
            drained["lifecycle"]["ifIdle"]["allowed"] == true
                && drained["lifecycle"]["admission"] == "draining"
                && drained["lifecycle"]["settled"]["allowed"] == true
                && drained["restartSafe"] == true,
            "Runtime rotation admission or settlement is unconfirmed"
        );
        eprintln!(
            "Rotating idle Core/Runtime: {}",
            status["runtime"]["runtimeEpoch"]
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
        storage::write(
            &spec.directory()?.join("components.json"),
            &fresh.components,
        )?;
        storage::write(&spec.directory()?.join("service.json"), &next)?;
        *service = next;
        // 部署小到启动本身已达预警时，禁止在无新工作下反复重启。
        // 新实例已就绪；辅助观察失败不能再停止它，下次维护周期继续观察。
        self.disabled = timeout(
            Duration::from_secs(3),
            rpc(&service, "areal/server/status", json!({})),
        )
        .await
        .is_ok_and(|result| {
            result.is_ok_and(|status| status["runtime"]["rotationRecommended"] == true)
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};

    async fn stalled_admission(cancel: bool) {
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
            owner: None,
            endpoint: format!("ws://{}", listener.local_addr().unwrap()),
            web_url: String::new(),
            auth_file: auth,
            log_file: directory.path().join("host.log"),
            host_pid: 1,
            core_pid: 2,
            state: State::Ready,
        };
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
            control(server_sock, &ctrl_service, ctrl_stopping, ctrl_shutdown).await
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
