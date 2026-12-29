use super::*;
use std::time::Instant;

const RETRY_BACKOFF: Duration = Duration::from_secs(5);
const LOG_INTERVAL: Duration = Duration::from_secs(60);

struct RetryEntry {
    generation: Option<String>,
    preparation: bool,
    deadline: Instant,
    next_log: Instant,
}

// 底层错误可能包含鉴权头、路径或原始响应，只记录可公开的错误类别。
fn retry_cause(error: &anyhow::Error) -> &'static str {
    if let Some(error) = error.downcast_ref::<wire::Error>() {
        error.code
    } else if error.is::<serde_json::Error>() {
        "invalidJson"
    } else if error.is::<std::io::Error>() {
        "io"
    } else if error.is::<RpcFailure>() {
        "coreRpc"
    } else if error.is::<tokio_tungstenite::tungstenite::Error>() {
        "websocket"
    } else {
        "schedulePreparationFailed"
    }
}

// 旧版刷新文件不再参与准入或恢复。只清理私有启动目录下的固定文件，不跟随目录软链。
fn remove_obsolete_refresh_files(host: &Host) {
    let root = host.home.join("host/launch");
    if storage::check_private_dir(&root).is_err() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let directory = entry.path();
        if storage::check_private_dir(&directory).is_ok() {
            let _ = std::fs::remove_file(directory.join("schedule-refresh.json"));
        }
    }
}

pub(crate) async fn run(host: Rc<Host>) {
    remove_obsolete_refresh_files(&host);
    let mut workers = JoinSet::new();
    let mut active = std::collections::BTreeSet::new();
    let mut retry = BTreeMap::<String, RetryEntry>::new();
    let mut changes = host.changes.subscribe();
    loop {
        let now = Instant::now();
        let projects = host
            .slots
            .borrow()
            .iter()
            .filter(|(id, slot)| {
                let owned = !slot.uncertain_start
                    && slot.writer.is_some()
                    && slot
                        .service
                        .as_ref()
                        .is_some_and(|service| service.owner.as_ref() == Some(&host.owner()));
                let eligible = (slot.state == "ready" || slot.state == "unavailable") && owned;
                if !eligible || active.contains(*id) {
                    return false;
                }
                let current_generation = slot
                    .service
                    .as_ref()
                    .map(|service| service.identity.generation.as_str());
                let current_preparation =
                    !host.schedules.suppressed(id) && !host.schedules.import_blocked(id);
                // 退避只约束同一服务代际与同一准备模式；换代或模式切换后立刻重连，避免正常休眠拖慢新启动。
                retry.get(*id).is_none_or(|entry| {
                    entry.generation.as_deref() != current_generation
                        || entry.preparation != current_preparation
                        || now >= entry.deadline
                })
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in projects {
            active.insert(id.clone());
            let host = host.clone();
            workers.spawn_local(async move {
                let outcome = project(host, id.clone()).await;
                (id, outcome)
            });
        }
        tokio::select! {
            result = workers.join_next(), if !workers.is_empty() => {
                if let Some(Ok((id, outcome))) = result {
                    active.remove(&id);
                    match outcome {
                        WorkerExit::Retired => {
                            retry.remove(&id);
                        }
                        WorkerExit::Failed { generation, preparation, error } => {
                            let now = Instant::now();
                            let next_log = retry.get(&id)
                                .filter(|last| last.generation == generation && last.preparation == preparation && now < last.next_log)
                                .map_or_else(|| {
                                    eprintln!("[schedule_connection] {}", json!({
                                        "event":"retry", "projectId":id, "generation":generation,
                                        "preparation":preparation, "cause":retry_cause(&error),
                                        "backoffMs":RETRY_BACKOFF.as_millis(),
                                    }));
                                    now + LOG_INTERVAL
                                }, |last| last.next_log);
                            retry.insert(
                                id.clone(),
                                RetryEntry {
                                    generation: generation.clone(),
                                    preparation,
                                    deadline: now + RETRY_BACKOFF,
                                    next_log,
                                },
                            );
                            let superseded = host.schedules.connections.sessions.borrow().contains_key(&id)
                                || host.slots.borrow().get(&id).is_some_and(|slot| {
                                    slot.state == "ready"
                                        && slot.service.as_ref().is_some_and(|service| {
                                            generation.as_deref() != Some(service.identity.generation.as_str())
                                        })
                                });
                            if !superseded {
                                let _ = host.schedules.preparation_result(&id, Err(error));
                            }
                            host.schedules.wake.notify_one();
                        }
                    }
                    host.schedules.connections.changed.notify_waiters();
                    host.changed();
                }
            },
            _ = changes.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
        }
    }
}
