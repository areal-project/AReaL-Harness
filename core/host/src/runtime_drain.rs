//! Host 绑定全局请求身份，监督进程持锁校验 epoch 并提供唯一结算证据。
use super::*;
use areal_protocol::{
    host::LocalProjectRuntimeDrainParams as Params,
    service::{RotationStrategy, RuntimeDrain},
};
use tokio::time::{Instant, timeout_at};

const METHOD: &str = "project.runtimeDrain";

pub(crate) fn offline(home: &std::path::Path, id: &str, record: Value) -> Result<Value> {
    let op: Operation = serde_json::from_value(record)?;
    ensure!(
        op.receipt["requestId"] == id,
        "runtime drain request mismatch"
    );
    Ok(evidence(home, &op)?.map_or(op.receipt, |(_, current)| current.receipt))
}

fn evidence(
    home: &std::path::Path,
    op: &Operation,
) -> Result<Option<(std::path::PathBuf, Operation)>> {
    if op.settled() {
        return Ok(None);
    }
    let receipt = &op.receipt;
    let id = receipt["requestId"].as_str().context("missing drain id")?;
    let service = receipt["serviceId"]
        .as_str()
        .context("missing service id")?;
    let path = storage::rotation_path(&storage::registry(home, service)?, id);
    let Some(current) = storage::read_optional::<Operation>(&path)? else {
        return Ok(None);
    };
    ensure!(
        current.digest == op.digest
            && [
                "version",
                "method",
                "requestId",
                "projectId",
                "hostId",
                "generation",
                "strategy",
                "serviceId",
                "serviceGeneration",
                "previousRuntimeEpoch"
            ]
            .iter()
            .all(|&key| receipt[key] == current.receipt[key]),
        "runtime drain evidence mismatch"
    );
    let typed: areal_protocol::host::RuntimeDrainReceipt =
        serde_json::from_value(current.receipt.clone())?;
    if current.receipt["state"] == "blocked" {
        ensure!(
            typed.blocked_counts.is_some() && !typed.cleanup_confirmed,
            "runtime rotation blocker evidence missing"
        );
    }
    if current.receipt["state"] == "completed" {
        ensure!(
            current.receipt["cleanupConfirmed"] == true
                && current.receipt["newRuntimeEpoch"]
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && receipt["previousRuntimeEpoch"] != v),
            "runtime replacement not confirmed"
        );
    }
    Ok(Some((path, current)))
}

impl Host {
    fn drain_lookup(&self, input: &Params, digest: &str) -> Result<Option<Value>> {
        let id = &input.request_id;
        if self.client_operation(id)?.is_some() {
            return Err(error("requestConflict", "requestId already bound"));
        }
        let Some(op) = self.receipt(id)? else {
            return Ok(None);
        };
        if op.digest != digest
            || op.receipt["hostId"] != self.identity.host_id
            || op.receipt["method"] != METHOD
        {
            return Err(error("requestConflict", "requestId already bound"));
        }
        self.drain_result(op).map(Some)
    }

    pub(super) fn drain_result(&self, op: Operation) -> Result<Value> {
        let Some((path, current)) = evidence(&self.home, &op)? else {
            return Ok(op.receipt);
        };
        let id = current.receipt["requestId"]
            .as_str()
            .context("missing drain id")?;
        if current.receipt != op.receipt {
            // 将未派发等审计证据一起接管，服务文件删除后仍可追溯。
            storage::write(&wire::operation_path(&self.home, id), &current)?;
            // Host 已持久接管终态，按现有操作保留期回收，避免服务目录无限累积。
            if current.settled() {
                let _ = std::fs::remove_file(path);
            }
            self.changed();
        }
        Ok(current.receipt)
    }

    pub(super) async fn runtime_drain(&self, input: Params) -> Result<Value> {
        wire::request_id(&input.request_id)?;
        let digest = storage::digest(&serde_json::to_vec(
            &json!({"method":METHOD,"params":input}),
        )?);
        if let Some(old) = self.drain_lookup(&input, &digest)? {
            return Ok(old);
        }
        let id = &input.project_id;
        if !(1..=60000).contains(&input.timeout_ms)
            || input
                .expected_host_generation
                .as_ref()
                .is_some_and(String::is_empty)
            || id.is_empty()
            || input.expected_runtime_epoch.is_empty()
            || input.expected_service_generation.is_empty()
        {
            return Err(error("invalidRequest", "invalid maintenance parameters"));
        }
        let deadline = Instant::now() + Duration::from_millis(input.timeout_ms);
        let gate = self.gate(id)?;
        let guard = timeout_at(deadline, gate.write())
            .await
            .map_err(|_| error("stopInProgress", "project lifecycle busy"))?;
        if let Some(old) = self.drain_lookup(&input, &digest)? {
            return Ok(old);
        }
        if let Some(generation) = &input.expected_host_generation {
            self.generation(generation)?;
        }
        self.admission()?;
        self.reconcile_pending_blockers_locked(id, &input.request_id)
            .await?;
        self.check_pending(id, &input.request_id, PendingIntent::RuntimeDrain)
            .await?;
        let instance = Self::service_id(&self.slots.borrow()[id].registration);
        let command = RuntimeDrain {
            request_id: input.request_id.clone(),
            project_id: id.clone(),
            host_id: self.identity.host_id.clone(),
            host_generation: self.identity.generation.clone(),
            expected_service_generation: input.expected_service_generation.clone(),
            expected_runtime_epoch: input.expected_runtime_epoch.clone(),
            strategy: RotationStrategy::IfIdle,
            timeout_ms: input.timeout_ms,
            digest: digest.clone(),
        };
        let result = areal_local_service::runtime_drain(
            &self.home,
            &instance,
            command,
            deadline,
            || {
                self.admission()?;
                if self.drain_lookup(&input, &digest)?.is_some() {
                    return Err(error("requestConflict", "operation already accepted"));
                }
                let accepted = json!({
                    "version": VERSION, "method": METHOD, "requestId": input.request_id, "projectId": id,
                    "hostId": self.identity.host_id, "generation": self.identity.generation,
                    "serviceId": instance, "serviceGeneration": input.expected_service_generation,
                    "previousRuntimeEpoch": input.expected_runtime_epoch, "strategy": "ifIdle",
                    "state": "acceptedPending", "cleanupConfirmed": false
                });
                self.save(&input.request_id, &digest, &accepted)
            },
        ).await;
        if self.receipt(&input.request_id)?.is_none() {
            return Err(match result {
                Ok(Some(code)) if code == "generationMismatch" => error(
                    "generationMismatch",
                    "runtime or service generation changed",
                ),
                Ok(Some(code)) if code == "requestConflict" => {
                    error("requestConflict", "requestId already bound")
                }
                Err(e) if e.is::<wire::Error>() => e,
                _ => error("admissionUnknown", "runtime maintenance unavailable"),
            });
        }
        drop(guard);
        loop {
            let mut receipt = self
                .drain_lookup(&input, &digest)?
                .context("missing runtime drain receipt")?;
            if ReceiptState::settled(ReceiptState::of(&receipt)) || Instant::now() >= deadline {
                if receipt["state"] == "acceptedPending"
                    && !storage::rotation_path(
                        &storage::registry(&self.home, &instance)?,
                        &input.request_id,
                    )
                    .try_exists()?
                {
                    receipt["state"] = json!("admissionUnknown");
                    self.save(&input.request_id, &digest, &receipt)?;
                } else if receipt["state"] == "completed" {
                    let _ = timeout_at(deadline, self.project_status(id)).await;
                }
                return Ok(receipt);
            }
            tokio::time::sleep_until(deadline.min(Instant::now() + Duration::from_millis(40)))
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn lost_rotation_replies_reconcile_original_identity_before_generation_checks() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let service = Host::service_id(&host.slots.borrow()["project"].registration);
        let dir = storage::registry(&host.home, &service).unwrap();
        storage::private_dir(&dir).unwrap();
        let path = storage::control_socket(&dir).unwrap();
        storage::private_dir(path.parent().unwrap()).unwrap();
        let listener = UnixListener::bind(path).unwrap();
        let request = |id: &str| {
            json!({"requestId":id,"projectId":"project","expectedHostGeneration":host.identity.generation,
            "expectedServiceGeneration":"service","expectedRuntimeEpoch":"old","strategy":"ifIdle","timeoutMs":3000})
        };
        for field in [
            "requestId",
            "expectedServiceGeneration",
            "expectedRuntimeEpoch",
            "projectId",
            "timeoutMs",
            "strategy",
        ] {
            let mut params = request(&uuid::Uuid::new_v4().to_string());
            params.as_object_mut().unwrap().remove(field);
            assert!(host.dispatch(METHOD, params).await.is_err());
        }
        let mut empty = request(&uuid::Uuid::new_v4().to_string());
        empty["expectedHostGeneration"] = json!("");
        let err = host.dispatch(METHOD, empty).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<wire::Error>().unwrap().code,
            "invalidRequest"
        );
        let mut cancel = request(&uuid::Uuid::new_v4().to_string());
        cancel["strategy"] = json!("cancel");
        assert!(host.dispatch(METHOD, cancel).await.is_err());
        for phase in ["admission", "cleanup"] {
            let id = uuid::Uuid::new_v4().to_string();
            let params = request(&id);
            let mut original = Box::pin(host.dispatch(METHOD, params.clone()));
            let received = async {
                let (socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let cmd: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(cmd["command"]["requestId"], id);
                assert!(host.receipt(&id).unwrap().is_none());
                reader
                    .get_mut()
                    .write_all(b"{\"result\":\"runtimeDrainReady\"}\n")
                    .await
                    .unwrap();
                assert_eq!(reader.read_u8().await.unwrap(), b'1');
                let mut admitted = host.receipt(&id).unwrap().unwrap();
                assert_eq!(admitted.receipt["state"], "acceptedPending");
                let path = storage::rotation_path(&dir, &id);
                if phase == "cleanup" {
                    admitted.receipt["state"] = json!("settlementIncomplete");
                    storage::write(&path, &admitted).unwrap();
                }
                admitted
            };
            let mut admitted = tokio::select! {
                result=&mut original=>panic!("unexpected early result: {result:?}"),
                op=received=>op,
            };
            drop(original);
            let lookup = host.dispatch(METHOD, params.clone()).await.unwrap();
            assert_eq!(lookup, admitted.receipt);
            admitted.receipt["state"] = json!("completed");
            admitted.receipt["cleanupConfirmed"] = json!(true);
            admitted.receipt["newRuntimeEpoch"] = json!("new");
            storage::write(&storage::rotation_path(&dir, &id), &admitted).unwrap();
            let path = storage::rotation_path(&dir, &id);
            let prior = host.receipt(&id).unwrap().unwrap().receipt;
            assert_eq!(
                crate::operation_offline(&host.home, &id).unwrap().unwrap(),
                admitted.receipt
            );
            assert!(path.exists());
            assert_eq!(host.receipt(&id).unwrap().unwrap().receipt, prior);
            let mut corrupt = serde_json::to_value(&admitted).unwrap();
            corrupt["receipt"]["serviceGeneration"] = json!("other");
            storage::write(&path, &corrupt).unwrap();
            assert!(crate::operation_offline(&host.home, &id).is_err());
            corrupt["receipt"] = admitted.receipt.clone();
            corrupt["digest"] = json!("different");
            storage::write(&path, &corrupt).unwrap();
            assert!(crate::operation_offline(&host.home, &id).is_err());
            storage::write(&path, &admitted).unwrap();
            assert_eq!(
                host.dispatch(METHOD, params.clone()).await.unwrap(),
                admitted.receipt
            );
            assert_eq!(
                host.dispatch("host.operation", json!({"requestId":id}))
                    .await
                    .unwrap()["operation"],
                admitted.receipt
            );
            let mut other = params;
            other["expectedHostGeneration"] = json!("different");
            let err = host.dispatch(METHOD, other).await.unwrap_err();
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "requestConflict"
            );
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut stale = request(&id);
        stale["expectedHostGeneration"] = json!("different");
        let err = host.dispatch(METHOD, stale).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<wire::Error>().unwrap().code,
            "generationMismatch"
        );
        assert!(host.receipt(&id).unwrap().is_none());
    }

    #[tokio::test]
    async fn pending_drain_only_blocks_live_if_idle_operations() {
        for scenario in ["cancel", "superseded", "stopped"] {
            let root = tempfile::tempdir().unwrap();
            let host = schedules::tests::fixture(root.path());
            let registration = host.slots.borrow()["project"].registration.clone();
            storage::private_dir(&registration.data_dir).unwrap();
            let service = Host::service_id(&registration);
            let directory = storage::registry(&host.home, &service).unwrap();
            storage::private_dir(&directory).unwrap();
            let generation = uuid::Uuid::new_v4().to_string();
            let original = uuid::Uuid::new_v4().to_string();
            let old = if scenario == "superseded" {
                uuid::Uuid::new_v4().to_string()
            } else {
                generation.clone()
            };
            let pending = json!({"version":VERSION,"method":METHOD,"requestId":original,
                "projectId":"project","hostId":host.identity.host_id,"generation":host.identity.generation,
                "serviceId":service,"serviceGeneration":old,"previousRuntimeEpoch":"old",
                "strategy":"ifIdle","state":"settlementIncomplete","cleanupConfirmed":false});
            host.save(&original, "digest", &pending).unwrap();
            // 缺少停止或替代证据时，空闲轮换仍不可重放。
            assert!(
                host.check_pending("project", "next", PendingIntent::RuntimeDrain)
                    .await
                    .is_err()
            );
            if scenario != "cancel" {
                storage::write(
                    &directory.join("service.json"),
                    &json!({
                        "protocolVersion":1,"serviceId":service,"generation":generation,
                        "workspace":registration.workspace,"dataDir":registration.data_dir,
                        "configFingerprint":"fixture","owner":host.owner(),
                        "endpoint":"ws://127.0.0.1:1/","webUrl":"",
                        "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
                        "hostPid":1,"corePid":1,"state":"stopped"
                    }),
                )
                .unwrap();
                host.check_pending("project", "next", PendingIntent::RuntimeDrain)
                    .await
                    .unwrap();
            }
            let stop = || Stop {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                strategy: if scenario == "cancel" {
                    StopStrategy::Cancel
                } else {
                    StopStrategy::IfIdle
                },
                suppress_scheduling: true,
                project_id: None,
                service_generation: None,
            };
            let project = host
                .stop_project(Stop {
                    project_id: Some("project".into()),
                    service_generation: Some(generation),
                    ..stop()
                })
                .await;
            if scenario == "cancel" {
                // 放行到服务发现，缺失的 service.json 不可伪造为停止成功。
                assert!(project.unwrap_err().is::<std::io::Error>());
            } else {
                assert_eq!(project.unwrap()["state"], "completed");
            }
            assert_eq!(host.stop_host(stop()).await.unwrap()["state"], "completed");
            assert_eq!(host.receipt(&original).unwrap().unwrap().receipt, pending);
        }
    }

    #[tokio::test]
    async fn response_timeout_preserves_service_admission() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let service = Host::service_id(&host.slots.borrow()["project"].registration);
        let dir = storage::registry(&host.home, &service).unwrap();
        storage::private_dir(&dir).unwrap();
        let path = storage::control_socket(&dir).unwrap();
        storage::private_dir(path.parent().unwrap()).unwrap();
        let listener = UnixListener::bind(path).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let params = json!({"requestId":id,"projectId":"project","expectedServiceGeneration":"service",
            "expectedRuntimeEpoch":"old","strategy":"ifIdle","timeoutMs":250});
        let peer = async {
            let mut reader = BufReader::new(listener.accept().await.unwrap().0);
            reader.read_line(&mut String::new()).await.unwrap();
            reader
                .get_mut()
                .write_all(b"{\"result\":\"runtimeDrainReady\"}\n")
                .await
                .unwrap();
            assert_eq!(reader.read_u8().await.unwrap(), b'1');
            storage::write(
                &storage::rotation_path(&dir, &id),
                &host.receipt(&id).unwrap().unwrap(),
            )
            .unwrap();
        };
        let (result, ()) = tokio::join!(host.dispatch(METHOD, params), peer);
        assert_eq!(result.unwrap()["state"], "acceptedPending");
        assert_eq!(
            host.receipt(&id).unwrap().unwrap().receipt["state"],
            "acceptedPending"
        );
    }
}
