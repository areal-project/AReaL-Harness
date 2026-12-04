//! 同一次实际请求的容量所有者共享退避边界；独立调用适配器仍保持原重试策略。

use super::*;
use std::{future::Future, sync::Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RequestPhase {
    Waiting,
    Active,
    Backoff,
}

type RetryBudget = Box<dyn Fn() -> Result<()> + Send + Sync>;
type Observer = Box<dyn Fn(RequestPhase) + Send + Sync>;

pub(crate) struct RequestCapacity {
    semaphore: Arc<Semaphore>,
    permit: Mutex<Option<OwnedSemaphorePermit>>,
    reserve_retry: RetryBudget,
    observer: Option<Observer>,
    cancel: Option<CancellationToken>,
}

tokio::task_local! {
    static REQUEST_CAPACITIES: Vec<Arc<RequestCapacity>>;
}

impl RequestCapacity {
    pub(crate) fn new(
        semaphore: Arc<Semaphore>,
        permit: OwnedSemaphorePermit,
        reserve_retry: RetryBudget,
        observer: Option<Observer>,
        cancel: Option<CancellationToken>,
    ) -> Arc<Self> {
        Arc::new(Self {
            semaphore,
            permit: Mutex::new(Some(permit)),
            reserve_retry,
            observer,
            cancel,
        })
    }

    pub(crate) fn current_cancel() -> Option<CancellationToken> {
        REQUEST_CAPACITIES
            .try_with(|owners| owners.iter().find_map(|owner| owner.cancel.clone()))
            .ok()
            .flatten()
    }

    pub(super) fn check_dispatch(
        audit: &mut audit::Audit,
        stage: audit::DispatchStage,
    ) -> Result<()> {
        let cancelled = REQUEST_CAPACITIES
            .try_with(|owners| {
                owners
                    .iter()
                    .filter_map(|owner| owner.cancel.as_ref())
                    .any(CancellationToken::is_cancelled)
            })
            .unwrap_or(false);
        // 取消后仍会轮询在途请求以收取终态；该许可不能被用来发送尚未派发的新请求。
        audit.record_dispatch(stage, cancelled);
        if cancelled {
            anyhow::bail!(crate::outcome::TurnCancelled);
        }
        Ok(())
    }

    pub(crate) async fn scope<T>(self: &Arc<Self>, future: impl Future<Output = T>) -> T {
        let mut owners = REQUEST_CAPACITIES
            .try_with(Clone::clone)
            .unwrap_or_default();
        owners.push(self.clone());
        REQUEST_CAPACITIES.scope(owners, future).await
    }

    fn suspend(&self) {
        let permit = self.permit.lock().unwrap().take();
        if let Some(permit) = permit {
            if let Some(observer) = &self.observer {
                observer(RequestPhase::Backoff);
            }
            drop(permit);
        }
    }

    async fn resume(&self) -> Result<()> {
        if let Some(observer) = &self.observer {
            observer(RequestPhase::Waiting);
        }
        let admission = self.semaphore.clone().acquire_owned();
        let permit = if let Some(cancel) = &self.cancel {
            tokio::select! { biased;
                _ = cancel.cancelled() => bail!("cancelled before HTTP retry admission"),
                permit = admission => permit?,
            }
        } else {
            admission.await?
        };
        // 每次再次取得容量都重新记账；预算拒绝时不会发出网络请求。
        (self.reserve_retry)()?;
        *self.permit.lock().unwrap() = Some(permit);
        if let Some(observer) = &self.observer {
            observer(RequestPhase::Active);
        }
        Ok(())
    }
}

impl Drop for RequestCapacity {
    fn drop(&mut self) {
        self.suspend();
    }
}

// 429 表示推理已被拒绝。最多额外保留 16 个响应读取错误体，重试发送仍需按原顺序重新准入、记账。
pub(super) async fn rejected_reader() -> Option<tokio::sync::SemaphorePermit<'static>> {
    static READERS: Semaphore = Semaphore::const_new(16);
    if let Ok(reader) = READERS.try_acquire() {
        let _ = REQUEST_CAPACITIES.try_with(|owners| {
            for owner in owners.iter().rev() {
                owner.suspend();
            }
        });
        Some(reader)
    } else if REQUEST_CAPACITIES
        .try_with(|owners| !owners.is_empty())
        .unwrap_or(false)
    {
        // 附加名额用尽时，仍在原推理许可内判定错误，不因为争用直接跳过硬配额证据。
        None
    } else {
        // 独立适配器没有 Engine 的许可托底，等待也受调用方的错误体截止时间限制。
        Some(
            READERS
                .acquire()
                .await
                .expect("static semaphore is never closed"),
        )
    }
}

pub(super) async fn retry_after(delay: Duration) -> Result<()> {
    let owners = REQUEST_CAPACITIES
        .try_with(Clone::clone)
        .unwrap_or_default();
    // 先结束当前请求，按相反顺序归还所有嵌套许可；重新准入保持原锁顺序。
    for owner in owners.iter().rev() {
        owner.suspend();
    }
    if let Some(cancel) = RequestCapacity::current_cancel() {
        tokio::select! { biased;
            _ = cancel.cancelled() => bail!("cancelled during HTTP retry backoff"),
            _ = tokio::time::sleep(delay) => {},
        }
    } else {
        tokio::time::sleep(delay).await;
    }
    for owner in &owners {
        owner.resume().await?;
    }
    Ok(())
}
