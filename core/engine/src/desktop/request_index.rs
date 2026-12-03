//! 索引只定位原 Thread；是否受理、参数摘要与回执始终回到该 Thread 的原记录核对。
use super::*;

#[derive(Default)]
pub(super) struct RequestLocks(std::sync::Mutex<BTreeMap<String, std::sync::Weak<Mutex<()>>>>);

impl RequestLocks {
    pub(super) async fn lock(&self, key: String) -> tokio::sync::OwnedMutexGuard<()> {
        let gate = {
            let mut gates = self.0.lock().unwrap();
            gates.retain(|_, gate| gate.strong_count() > 0);
            gates
                .get(&key)
                .and_then(std::sync::Weak::upgrade)
                .unwrap_or_else(|| {
                    let gate = Arc::new(Mutex::new(()));
                    gates.insert(key, Arc::downgrade(&gate));
                    gate
                })
        };
        gate.lock_owned().await
    }
}

#[derive(Default)]
pub(crate) struct RequestIndex(std::sync::RwLock<Locations>);

#[derive(Default)]
struct Locations {
    counts: BTreeMap<String, usize>,
    by_request: BTreeMap<(String, String), Vec<(String, String)>>,
}

impl RequestIndex {
    fn keep_uncertain(&self, thread: &str, identity: &str, request: &str, method: &str) {
        let mut index = self.0.write().unwrap();
        let owners = index
            .by_request
            .entry((identity.into(), request.into()))
            .or_default();
        if !owners.iter().any(|(m, id)| m == method && id == thread) {
            owners.push((method.into(), thread.into()));
        }
    }
    /// Thread 的受理键只追加；每次正常持久化仅登记本次新增的键，不复制结果或历史。
    pub(crate) fn publish(&self, thread: &Thread) {
        let Some(receipts) = thread
            .desktop
            .as_ref()
            .map(|data| &data.receipts)
            .filter(|r| !r.is_empty())
        else {
            return;
        };
        if self.0.read().unwrap().counts.get(&thread.id) == Some(&receipts.len()) {
            return;
        }
        let mut index = self.0.write().unwrap();
        let start = index
            .counts
            .insert(thread.id.clone(), receipts.len())
            .unwrap_or(0);
        for receipt in receipts.iter().skip(start) {
            index
                .by_request
                .entry((receipt.identity.clone(), receipt.request_id.clone()))
                .or_default()
                .push((receipt.method.clone(), thread.id.clone()));
        }
    }

    pub(super) fn threads(
        &self,
        identity: &str,
        request: &str,
        method: Option<&str>,
    ) -> std::collections::BTreeSet<String> {
        self.0
            .read()
            .unwrap()
            .by_request
            .get(&(identity.into(), request.into()))
            .into_iter()
            .flatten()
            .filter(|(m, _)| method.is_none_or(|method| m == method))
            .map(|(_, id)| id.clone())
            .collect()
    }
}

impl Engine {
    pub(super) async fn recover_thread_receipt(
        &self,
        cell: &Cell,
        identity: &str,
        request: &str,
        method: &str,
        hash: &str,
    ) -> Option<Thread> {
        let saved = match self.store.read_thread_record(&cell.id).await {
            Ok(saved) => saved,
            Err(error) => {
                // 读不到事实不等于未创建。只在已确认原路径不存在时允许本代静默放弃定位。
                if !error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                {
                    self.desktop
                        .request_index
                        .keep_uncertain(&cell.id, identity, request, method);
                }
                return None;
            }
        };
        if saved.id != cell.id
            || saved
                .desktop
                .as_ref()
                .and_then(|d| receipt(d, identity, request, method, hash).ok().flatten())
                .is_none()
        {
            return None;
        }
        self.desktop.request_index.publish(&saved);
        Some(saved)
    }

    /// rename 后目录同步仍可能失败。只发布同一 UUID 与原回执，保留不确定结果，绝不激活。
    pub(super) async fn recover_derived_creation(
        &self,
        slot: crate::sessions::ThreadSlot<'_>,
        cell: &Arc<Cell>,
        identity: &str,
        request: &str,
        method: &str,
        hash: &str,
    ) {
        if let Some(saved) = self
            .recover_thread_receipt(cell, identity, request, method, hash)
            .await
        {
            let mut state = cell.state.lock().await;
            state.thread = saved;
            state.poisoned = true;
            slot.publish(cell).await;
        }
    }

    pub(super) async fn original_thread_receipt(
        &self,
        identity: &str,
        request: &str,
        method: &str,
        hash: &str,
    ) -> Result<Option<(Thread, Value)>> {
        let owners = self
            .desktop
            .request_index
            .threads(identity, request, Some(method));
        let mut owners = owners.iter();
        let Some(id) = owners.next() else {
            return Ok(None);
        };
        if owners.next().is_some() {
            return Err(Error::Storage("ambiguous original Thread receipt".into()));
        }
        // 目标已落盘但尚未发布、或已损坏时不得当作“未受理”另建一个。
        let cell = self.raw_cell(id).await.map_err(|error| match error {
            Error::NotFound => Error::Storage(
                "original target is not confirmed; inspect the original request".into(),
            ),
            other => other,
        })?;
        let state = cell.state.lock().await;
        let value = state
            .thread
            .desktop
            .as_ref()
            .map(|d| receipt(d, identity, request, method, hash))
            .transpose()?
            .flatten()
            .ok_or_else(|| Error::Storage("original Thread receipt missing".into()))?;
        Ok(Some((state.thread.clone(), value)))
    }
}
