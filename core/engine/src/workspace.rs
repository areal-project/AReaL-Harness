//! 共享作者的租约覆盖实际副作用与进程生命周期，不占用无副作用的模型等待。

use crate::*;
use sha2::{Digest, Sha256};

// 缺少完整版本时，首次写只建立稳定的观察窗口；直到模型收到锁内的新读证据才能改动。
// 按全会话单调条目序号锚定冲突边界，已确认送达的冲突被上下文压缩归档后，新读证据仍能解除门禁。
pub(crate) enum WorkspaceRecheck {
    OnFirstWrite,
    ReadAfter { conflict_ordinal: u64 },
}

fn last_turn_base_ordinal(thread: &Thread) -> u64 {
    let archived = thread.history_archive.as_ref().map_or(0, |a| a.items);
    let earlier_hot: u64 = thread
        .turns
        .iter()
        .rev()
        .skip(1)
        .map(|t| t.items.len() as u64)
        .sum();
    archived + earlier_hot
}

/// 嵌套叶子不会作为模型的独立 tool 响应回放。从最近一次冲突调用起向前回溯同一 Turn 父链，返回冲突项下标与顶层回执项 ID。
fn model_receipt_item<'a>(items: &'a [Item], target: &str) -> Option<(usize, &'a str)> {
    let start = items.iter().rposition(
        |item| matches!(item, Item::DynamicToolCall { call_id, .. } if call_id == target),
    )?;
    let mut current = target;
    for item in items[..=start].iter().rev() {
        if let Item::DynamicToolCall {
            id,
            call_id,
            execution,
            ..
        } = item
            && call_id == current
        {
            match &execution.parent_call_id {
                Some(parent) => current = parent,
                None => return Some((start, id.as_str())),
            }
        }
    }
    None
}

fn record_conflict_anchor(thread: &Thread, call_id: &str) -> (u64, Option<String>) {
    let base = last_turn_base_ordinal(thread);
    let items = &thread.turns.last().unwrap().items;
    match model_receipt_item(items, call_id) {
        Some((idx, root_id)) => (base + idx as u64, Some(root_id.to_owned())),
        None => (base + items.len().saturating_sub(1) as u64, None),
    }
}

pub(crate) fn accept_workspace_observations(state: &mut State, messages: &[model::Message]) {
    let base_ordinal = last_turn_base_ordinal(&state.thread);
    let items = &state.thread.turns.last().unwrap().items;
    let active = state.active.as_mut().unwrap();
    // 从末尾反向对齐本轮顶层已完成工具项与已送达模型的 tool 消息，防止模型跨轮复用相同 call_id 时误命中旧轮回执。
    let mut observed_items = std::collections::HashSet::new();
    for (item, msg) in items
        .iter()
        .rev()
        .filter(|item| {
            matches!(
                item,
                Item::DynamicToolCall {
                    status,
                    execution,
                    ..
                } if *status != areal_protocol::ToolStatus::InProgress
                    && execution.parent_call_id.is_none()
            )
        })
        .zip(messages.iter().rev().filter(|m| m.role == "tool"))
    {
        if let Item::DynamicToolCall { id, call_id, .. } = item
            && msg.tool_call_id.as_deref() == Some(call_id.as_str())
        {
            observed_items.insert(id.as_str());
        } else {
            break;
        }
    }
    let conflict_observed = if let Some(root_id) = active.workspace_conflict_root_id.as_deref() {
        observed_items.contains(root_id)
    } else {
        active
            .workspace_conflict_call
            .as_deref()
            .and_then(|id| model_receipt_item(items, id))
            .is_some_and(|(_, root_id)| observed_items.contains(root_id))
    };
    if conflict_observed {
        active.workspace_conflict_call = None;
        active.workspace_conflict_root_id = None;
    }
    if active.workspace_conflict_call.is_none()
        && let Some(WorkspaceRecheck::ReadAfter { conflict_ordinal }) = &active.workspace_recheck
        && items.iter().enumerate().any(|(idx, item)| {
            base_ordinal + (idx as u64) > *conflict_ordinal
                && matches!(
                    item,
                    Item::DynamicToolCall {
                        id,
                        tool,
                        success: Some(true),
                        execution,
                        ..
                    } if execution.parent_call_id.is_none()
                        && execution.outcome == areal_protocol::ToolOutcome::Succeeded
                        && execution.backend.as_deref() == Some("runtime")
                        && execution.hooks.is_empty()
                        && matches!(
                            tool.as_str(),
                            "fs_read" | "read_file" | "fs_list" | "fs_stat" | "search_files"
                        )
                        && observed_items.contains(id.as_str())
                )
        })
    {
        active.workspace_recheck = None;
    }
}
pub(crate) struct Version {
    files: BTreeMap<String, (String, u32)>,
}

impl Version {
    fn read(root: &Path) -> anyhow::Result<Self> {
        use rustix::fs::{self, Dir, Mode, OFlags};
        use std::{fs::File, io::Read, os::unix::fs::MetadataExt};
        const FLAGS: OFlags = OFlags::RDONLY
            .union(OFlags::DIRECTORY)
            .union(OFlags::NOFOLLOW)
            .union(OFlags::CLOEXEC)
            .union(OFlags::NONBLOCK);
        fn visit(
            dir: &File,
            prefix: &str,
            depth: usize,
            version: &mut Version,
            budget: &mut usize,
            entries: &mut usize,
        ) -> anyhow::Result<()> {
            anyhow::ensure!(
                depth < 40,
                "shared workspace depth exceeds version capacity"
            );
            for entry in Dir::read_from(dir)? {
                let entry = entry?;
                let name = entry
                    .file_name()
                    .to_str()
                    .map_err(|_| anyhow::anyhow!("shared workspace has a non-UTF8 path"))?;
                if matches!(name, "." | "..") {
                    continue;
                }
                *entries += 1;
                anyhow::ensure!(
                    *entries <= 20000,
                    "shared workspace entry version capacity exceeded"
                );
                let path = if prefix.is_empty() {
                    name.to_owned()
                } else {
                    format!("{prefix}/{name}")
                };
                anyhow::ensure!(
                    path.len() <= 4096,
                    "shared workspace path exceeds version capacity"
                );
                let mut file: File = fs::openat(
                    dir,
                    name,
                    FLAGS.difference(OFlags::DIRECTORY),
                    Mode::empty(),
                )?
                .into();
                let metadata = file.metadata()?;
                let mode = metadata.mode() & 0o7777;
                if metadata.is_dir() {
                    version
                        .files
                        .insert(path.clone(), ("directory".into(), mode));
                    visit(&file, &path, depth + 1, version, budget, entries)?;
                    continue;
                }
                anyhow::ensure!(
                    name != ".git",
                    "linked Git metadata cannot be completely versioned inside this workspace"
                );
                anyhow::ensure!(
                    metadata.is_file() && metadata.nlink() == 1 && metadata.len() <= *budget as u64,
                    "shared workspace contains an unsupported or oversized version input: {path}"
                );
                let mut hash = Sha256::new();
                let mut bytes = 0;
                let mut buffer = [0u8; 32768];
                loop {
                    let count = file.read(&mut buffer)?;
                    if count == 0 {
                        break;
                    }
                    bytes += count;
                    anyhow::ensure!(
                        bytes <= *budget,
                        "shared workspace byte version capacity exceeded"
                    );
                    hash.update(&buffer[..count]);
                }
                let after = file.metadata()?;
                anyhow::ensure!(
                    after.len() == bytes as u64
                        && after.nlink() == 1
                        && after.mode() & 0o7777 == mode,
                    "shared workspace changed during version observation: {path}"
                );
                *budget -= bytes;
                version
                    .files
                    .insert(path, (format!("{:x}", hash.finalize()), mode));
            }
            Ok(())
        }
        let directory: File = fs::open(root, FLAGS, Mode::empty())?.into();
        let mut version = Self {
            files: BTreeMap::from([(
                String::new(),
                ("directory".into(), directory.metadata()?.mode() & 0o7777),
            )]),
        };
        // 版本闭包包含忽略产物和本地 Git 状态；源码投影不能证明共享环境没有变化。
        visit(
            &directory,
            "",
            0,
            &mut version,
            &mut (64 * 1024 * 1024),
            &mut 0,
        )?;
        Ok(version)
    }
    fn changes(&self, next: &Self) -> Vec<String> {
        self.files
            .keys()
            .chain(next.files.keys())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .filter(|path| self.files.get(*path) != next.files.get(*path))
            .take(33)
            .cloned()
            .collect()
    }
}

impl Engine {
    async fn current_workspace_version(&self, cell: &Arc<Cell>) -> anyhow::Result<Version> {
        let root = self
            .runtime
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("no owned source Runtime"))?
            .workspace
            .clone();
        anyhow::ensure!(
            !self.store.root().canonicalize()?.starts_with(&root),
            "Core state overlaps the shared workspace"
        );
        let (sent, received) = tokio::sync::oneshot::channel();
        // 可信只读版本任务也加入 Turn 清理，取消不能提前发布资源已释放。
        cell.state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .tools
            .spawn(async move {
                let result = tokio::task::spawn_blocking(move || Version::read(&root)).await;
                let _ = sent.send(result);
            });
        received.await??
    }

    pub(crate) async fn workspace_refresh_guard(
        &self,
        cell: &Cell,
    ) -> areal_runtime_protocol::Result<()> {
        if cell.state.lock().await.active.as_ref().is_some_and(|a| {
            matches!(
                a.workspace_recheck,
                Some(WorkspaceRecheck::ReadAfter { .. })
            )
        }) {
            return Err(areal_runtime_protocol::Error::new(
                areal_runtime_protocol::ErrorCode::Conflict,
                "WORKSPACE_CHANGED_BEFORE_EXECUTION: NOT executed. First inspect current inputs with a directly exposed native file read in a separate model round under the retained lease.",
            ));
        }
        Ok(())
    }

    async fn can_reinspect_workspace(&self, cell: &Arc<Cell>) -> bool {
        let (thread, config, menu) = {
            let state = cell.state.lock().await;
            let active = state.active.as_ref().unwrap();
            (
                state.thread.clone(),
                state
                    .thread
                    .turns
                    .last()
                    .and_then(|t| t.configuration.clone())
                    .unwrap_or_default(),
                self.extensions.tool_menu(Some(active.model.as_ref())),
            )
        };
        let visible = self
            .visible_tools_for_menu(
                cell,
                &config,
                thread.desktop.is_some(),
                &thread,
                menu.compact,
            )
            .await;
        let visible = self.project_native_tools(cell, visible, &menu).await;
        let bindings = cell.bindings.read().await;
        visible
            .iter()
            .filter_map(|d| d["function"]["name"].as_str())
            .any(|n| {
                (!menu.program_only || menu.direct.iter().any(|d| d == n))
                    && bindings
                        .registry
                        .get(n)
                        .is_ok_and(|entry| self.supports_parallel_read_call(&entry))
            })
    }

    pub(crate) async fn initialize_workspace_view(
        &self,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<()> {
        let pinned = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .is_some_and(|active| active.workspace_exclusive);
        if pinned {
            return Ok(());
        }
        let assigned = cell
            .state
            .lock()
            .await
            .thread
            .desktop
            .as_ref()
            .is_some_and(|d| {
                d.execution_policy.exclusive_write || d.execution_policy.deferred_write
            });
        if !assigned || self.runtime.is_none() {
            return Ok(());
        }
        let guard = tokio::select! { biased;
            _ = cancel.cancelled() => anyhow::bail!("cancelled before shared source observation"),
            guard = self.workspace_gate.clone().read_owned() => guard,
        };
        let version = self.current_workspace_version(cell).await;
        drop(guard);
        match version {
            Ok(version) => {
                cell.state
                    .lock()
                    .await
                    .active
                    .as_mut()
                    .unwrap()
                    .workspace_version = Some(version)
            }
            Err(error) => {
                if self.can_reinspect_workspace(cell).await {
                    cell.state
                        .lock()
                        .await
                        .active
                        .as_mut()
                        .unwrap()
                        .workspace_recheck = Some(WorkspaceRecheck::OnFirstWrite);
                    cell.emit("areal/workspace/lease", json!({"status":"deferred","reason":tools::prefix(&error.to_string(),1024)}));
                    return Ok(());
                }
                cell.emit(
                    "areal/workspace/lease",
                    json!({"status":"pinned","reason":tools::prefix(&error.to_string(),1024)}),
                );
                // 无法证明源版本时保留原整轮互斥，不以不可表示的源码换取不安全并行。
                let guard = tokio::select! { biased;
                    _ = cancel.cancelled() => anyhow::bail!("cancelled before conservative writer admission"),
                    guard = self.workspace_gate.clone().write_owned() => guard,
                };
                self.ensure_workspace_processes_settled().await?;
                let mut state = cell.state.lock().await;
                let active = state.active.as_mut().unwrap();
                active.workspace_exclusive = true;
                active.workspace_lease_pinned = true;
                active.deferred_workspace_guard = Some(guard);
            }
        }
        Ok(())
    }

    pub(crate) async fn check_workspace_version(
        &self,
        cell: &Arc<Cell>,
        call_id: &str,
    ) -> Option<areal_runtime_protocol::Error> {
        {
            let mut state = cell.state.lock().await;
            let (conflict_ordinal, root_id) = record_conflict_anchor(&state.thread, call_id);
            let active = state.active.as_mut().unwrap();
            if matches!(
                active.workspace_recheck,
                Some(WorkspaceRecheck::OnFirstWrite)
            ) {
                active.workspace_lease_pinned = true;
                active.workspace_conflict_call = Some(call_id.to_owned());
                active.workspace_conflict_root_id = root_id;
                active.workspace_recheck = Some(WorkspaceRecheck::ReadAfter { conflict_ordinal });
                active.handles.clear_file_versions();
                return Some(areal_runtime_protocol::Error::new(
                    areal_runtime_protocol::ErrorCode::Conflict,
                    "WORKSPACE_CHANGED_BEFORE_EXECUTION: NOT executed. A stable writer lease was acquired for an unversionable workspace. Inspect current inputs with a directly exposed native file read before deciding on another write; the lease remains pinned.",
                ));
            }
        }
        let current = self.current_workspace_version(cell).await;
        let mut state = cell.state.lock().await;
        let (conflict_ordinal, root_id) = record_conflict_anchor(&state.thread, call_id);
        let active = state.active.as_mut().unwrap();
        let Ok(current) = current else {
            active.workspace_lease_pinned = true;
            active.workspace_version.as_ref()?;
            active.workspace_conflict_call = Some(call_id.to_owned());
            active.workspace_conflict_root_id = root_id;
            active.workspace_recheck = Some(WorkspaceRecheck::ReadAfter { conflict_ordinal });
            active.handles.clear_file_versions();
            return Some(areal_runtime_protocol::Error::new(
                areal_runtime_protocol::ErrorCode::Conflict,
                "WORKSPACE_CHANGED_BEFORE_EXECUTION: NOT executed. The workspace can no longer be versioned. Inspect current inputs with a directly exposed native read before a new write decision, or return a handoff if no direct read is available. The lease remains pinned.",
            ));
        };
        let changes = active
            .workspace_version
            .as_ref()
            .map(|old| old.changes(&current))
            .unwrap_or_default();
        active.workspace_version = Some(current);
        if changes.is_empty() {
            return None;
        }
        active.workspace_conflict_call = Some(call_id.to_owned());
        active.workspace_conflict_root_id = root_id;
        Some(areal_runtime_protocol::Error::new(areal_runtime_protocol::ErrorCode::Conflict,
            tools::prefix(&format!("WORKSPACE_CHANGED_BEFORE_EXECUTION: this call was NOT executed. Read current evidence and reconsider; no mutation was replayed. Changed source path examples while this writer yielded: {changes:?}"), 4096).to_owned()))
    }

    pub(crate) async fn yield_settled_workspace_lease(&self, cell: &Arc<Cell>) {
        let _transition = cell.workspace_transition.lock().await;
        let _resources = cell.resource_gate.lock().await;
        let (scope, thread_id, turn_id) = {
            let state = cell.state.lock().await;
            let Some(active) = state.active.as_ref() else {
                return;
            };
            if active.deferred_workspace_guard.is_none()
                || active.workspace_lease_pinned
                || active.workspace_conflict_call.is_some()
            {
                return;
            }
            (
                active.scope.clone(),
                state.thread.id.clone(),
                active.id.clone(),
            )
        };
        if let Some(scope) = scope {
            let Some(runtime) = &self.runtime else {
                return;
            };
            let Ok(info) = runtime
                .client
                .call::<_, areal_runtime_protocol::ScopeInfo>("scope.get", json!({"scopeId":scope}))
                .await
            else {
                return;
            };
            // 查询失败、清理未知、仍在运行及身份不一致时均保留租约。
            if info.scope_id != scope
                || info.owner.task_id != format!("{thread_id}/{turn_id}")
                || info.active_processes != 0
                || info.cleanup_error.is_some()
            {
                return;
            }
        }
        let Ok(version) = self.current_workspace_version(cell).await else {
            return;
        };
        let guard = {
            let mut state = cell.state.lock().await;
            let Some(active) = state.active.as_mut() else {
                return;
            };
            if active.id != turn_id || active.workspace_lease_pinned {
                return;
            }
            active.workspace_exclusive = false;
            active.workspace_version = Some(version);
            active.deferred_workspace_guard.take()
        };
        drop(guard);
        cell.emit(
            "areal/workspace/lease",
            json!({"threadId":thread_id,"turnId":turn_id,
            "status":"yielded","reason":"managed effects settled before model admission"}),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::Version;

    #[test]
    fn version_includes_ignored_runtime_files_and_local_git_state() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join(".gitignore"), "runtime/\n").unwrap();
        std::fs::create_dir(temp.path().join("runtime")).unwrap();
        std::fs::create_dir(temp.path().join(".git")).unwrap();
        std::fs::write(temp.path().join(".git/HEAD"), "first").unwrap();
        std::fs::write(temp.path().join("runtime/input"), "old").unwrap();
        let before = Version::read(temp.path()).unwrap();
        std::fs::write(temp.path().join("runtime/input"), "new").unwrap();
        std::fs::write(temp.path().join(".git/HEAD"), "second").unwrap();
        let changes = before.changes(&Version::read(temp.path()).unwrap());
        assert!(changes.contains(&"runtime/input".to_owned()));
        assert!(changes.contains(&".git/HEAD".to_owned()));
    }

    #[test]
    fn version_does_not_follow_external_git_metadata_or_dependency_links() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        symlink("/outside/dependency", temp.path().join("deps")).unwrap();
        assert!(Version::read(temp.path()).is_err());
        std::fs::remove_file(temp.path().join("deps")).unwrap();
        std::fs::write(temp.path().join(".git"), "gitdir: /outside/worktree").unwrap();
        assert!(Version::read(temp.path()).is_err());
    }

    #[tokio::test]
    async fn reused_call_ids_from_earlier_rounds_cannot_bypass_workspace_recheck() {
        use super::*;
        struct NoModel;
        #[async_trait::async_trait]
        impl model::Model for NoModel {
            fn name(&self) -> &str {
                "fixture"
            }
            async fn stream(&self, _: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
                unreachable!()
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.raw_cell(&thread.id).await.unwrap();
        let (_permit, admission) = {
            let sem = Arc::new(tokio::sync::Semaphore::new(1));
            let permit = sem.clone().acquire_owned().await.unwrap();
            (sem, permit)
        };
        let mut state = cell.state.lock().await;
        let turn: Turn = serde_json::from_value(json!({
            "id": "turn-1",
            "status": "inProgress",
            "items": [
                {"type":"dynamicToolCall","id":"pre-0","callId":"call_0","tool":"read_file","arguments":{"path":"a.txt"},"status":"completed","success":true,"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"op0","outcome":"succeeded","backend":"runtime"},"contentItems":[{"type":"inputText","text":"{}"}]},
                {"type":"dynamicToolCall","id":"pre-1","callId":"call_1","tool":"read_file","arguments":{"path":"b.txt"},"status":"completed","success":true,"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"op1","outcome":"succeeded","backend":"runtime"},"contentItems":[{"type":"inputText","text":"{}"}]},
                {"type":"dynamicToolCall","id":"conflict-write","callId":"call_0","tool":"fs_write","arguments":{"path":"a.txt","text":"x"},"status":"failed","success":false,"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"op2","outcome":"failed","backend":"core"},"contentItems":[{"type":"inputText","text":"conflict"}]}
            ],
            "error": null,
            "usage": null
        }))
        .unwrap();
        state.thread.turns.push(turn.clone());
        engine.activate(
            &cell,
            &mut state,
            &turn,
            tokio_util::sync::CancellationToken::new(),
            admission,
        );
        let (conflict_ordinal, root_id) = record_conflict_anchor(&state.thread, "call_0");
        let active = state.active.as_mut().unwrap();
        active.workspace_conflict_call = Some("call_0".into());
        active.workspace_conflict_root_id = root_id;
        active.workspace_recheck = Some(WorkspaceRecheck::ReadAfter { conflict_ordinal });

        // 旧轮次的 call_0/call_1 已在消息中，但冲突的 call_0 尚未送达模型：两者都不得清除。
        let stale_messages = vec![
            model::Message {
                role: "tool".into(),
                tool_call_id: Some("call_0".into()),
                ..model::Message::text("tool", "{}")
            },
            model::Message {
                role: "tool".into(),
                tool_call_id: Some("call_1".into()),
                ..model::Message::text("tool", "{}")
            },
        ];
        accept_workspace_observations(&mut state, &stale_messages);
        assert!(
            state
                .active
                .as_ref()
                .unwrap()
                .workspace_conflict_call
                .is_some()
        );
        assert!(state.active.as_ref().unwrap().workspace_recheck.is_some());

        // 冲突回执送达模型后，workspace_conflict_call 解除，但没有冲突后的新读证据，workspace_recheck 仍须保留。
        let mut with_conflict = stale_messages.clone();
        with_conflict.push(model::Message {
            role: "tool".into(),
            tool_call_id: Some("call_0".into()),
            ..model::Message::text("tool", "conflict")
        });
        accept_workspace_observations(&mut state, &with_conflict);
        assert!(
            state
                .active
                .as_ref()
                .unwrap()
                .workspace_conflict_call
                .is_none()
        );
        assert!(state.active.as_ref().unwrap().workspace_recheck.is_some());

        // 只有在冲突之后执行并送达模型的新原生读取（即使再次复用 call_1）才能解除 workspace_recheck。
        state.thread.turns[0].items.push(
            serde_json::from_value(json!({
                "type":"dynamicToolCall","id":"post-read","callId":"call_1","tool":"read_file","arguments":{"path":"a.txt"},"status":"completed","success":true,"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"op3","outcome":"succeeded","backend":"runtime"},"contentItems":[{"type":"inputText","text":"{}"}]
            }))
            .unwrap(),
        );
        with_conflict.push(model::Message {
            role: "tool".into(),
            tool_call_id: Some("call_1".into()),
            ..model::Message::text("tool", "{}")
        });
        accept_workspace_observations(&mut state, &with_conflict);
        assert!(state.active.as_ref().unwrap().workspace_recheck.is_none());
        drop(state);
        engine.shutdown().await;
    }
}

#[cfg(all(test, feature = "native-tests"))]
mod lease_recheck_test;
