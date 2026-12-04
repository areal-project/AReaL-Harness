use super::*;

/// 同一次准入存活期间可重用精确的绑定查证；归档会在候选快照里同步更新该键。
#[derive(Clone, Default)]
pub(crate) struct PinnedBinding {
    pub(super) owner: std::sync::Weak<()>,
    pub(super) archived: Option<Arc<(String, TaskRun)>>,
}

impl Engine {
    pub(crate) async fn pin_unarchived_bindings(
        &self,
        goal: &str,
        run: Option<&str>,
    ) -> Result<Vec<Arc<()>>> {
        pin_bindings(&self.task_modes.state, goal, run).await
    }
}

async fn pin_bindings(
    ledger: &Mutex<Snapshot>,
    goal: &str,
    run: Option<&str>,
) -> Result<Vec<Arc<()>>> {
    let keys: Vec<_> = std::iter::once(binding_key("goal", goal))
        .chain(run.map(|id| binding_key("run", id)))
        .collect();
    let mut state = ledger.lock().await;
    let heads: Vec<_> = keys
        .iter()
        .map(|key| state.catalog.bindings.get(&bucket(key)).cloned())
        .collect();
    if heads.iter().any(Option::is_some) {
        let root = state.root.clone();
        let reads: Vec<_> = keys.iter().cloned().zip(heads.iter().cloned()).collect();
        drop(state);
        let indexed = tokio::task::spawn_blocking(move || -> Result<bool> {
            let reader = Snapshot {
                root,
                ..Default::default()
            };
            for (key, head) in reads {
                if reader
                    .index_get_at::<Binding>(head.as_ref(), &key)?
                    .is_some()
                {
                    return Ok(true);
                }
            }
            Ok(false)
        })
        .await
        .map_err(storage)??;
        state = ledger.lock().await;
        if keys
            .iter()
            .zip(heads)
            .any(|(key, head)| state.catalog.bindings.get(&bucket(key)) != head.as_ref())
        {
            return Err(Error::Conflict);
        }
        if indexed {
            // 索引命中本身不是完整回执；原归档缺失或身份不符应报告存储错误。
            let snapshot = state.clone();
            drop(state);
            let goal = goal.to_owned();
            let run = run.map(str::to_owned);
            let archived =
                tokio::task::spawn_blocking(move || snapshot.cold_run(Some(&goal), run.as_deref()))
                    .await
                    .map_err(storage)??;
            return Err(if archived.is_some() {
                Error::Conflict
            } else {
                storage("Task binding missing from checked index")
            });
        }
    }
    state
        .pinned_bindings
        .retain(|_, pin| pin.owner.strong_count() != 0);
    Ok(keys
        .into_iter()
        .map(|key| {
            let pin = state.pinned_bindings.entry(key).or_default();
            if let Some(owner) = pin.owner.upgrade() {
                return owner;
            }
            let owner = Arc::new(());
            pin.owner = Arc::downgrade(&owner);
            owner
        })
        .collect())
}

#[cfg(test)]
mod tests;
