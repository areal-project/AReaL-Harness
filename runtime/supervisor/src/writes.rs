//! Conflict-aware write leases. Only admission bookkeeping is globally locked;
//! disjoint paths execute concurrently. Ordinary requests retain conflicting FIFO;
//! trusted hook groups reenter only covered paths within a fixed admission window.
//! After sealing, the next reservation queues behind earlier foreign waiters.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::Instant;

#[derive(Clone)]
pub(super) struct Participant {
    pub task: String,
    pub hook: bool,
    pub window: Duration,
}

#[derive(Default)]
pub(super) struct Writes {
    next: u64,
    requests: BTreeMap<u64, Request>,
    groups: BTreeMap<u64, Group>,
}

#[derive(Clone)]
struct Paths {
    // 不同名字可能指同一目录时宁可多互斥，但放宽组内重入必须能证明实际请求已被覆盖。
    conflicts: Vec<PathBuf>,
    covered: Vec<PathBuf>,
}

struct Request {
    paths: Paths,
    running: bool,
    participant: Option<Participant>,
    group: Option<u64>,
}
struct Group {
    task: String,
    paths: Paths,
    deadline: Option<Instant>,
    window: Duration,
    running: usize,
}
impl Writes {
    fn sequence(&mut self) -> u64 {
        let id = self.next;
        self.next = self
            .next
            .checked_add(1)
            .expect("write lease sequence exhausted");
        id
    }
    fn group(&mut self, paths: &Paths, participant: Option<&Participant>) -> Option<u64> {
        let participant = participant?;
        let now = Instant::now();
        if let Some((&id, _)) = self
            .groups
            .iter()
            .filter(|(_, g)| {
                g.task == participant.task
                    && g.deadline.is_none_or(|d| now < d)
                    && paths
                        .covered
                        .iter()
                        .all(|p| g.paths.covered.iter().any(|root| p.starts_with(root)))
            })
            .max_by_key(|(id, g)| (g.deadline.is_some(), **id))
        {
            return Some(id);
        }
        // Expansion creates an atomic new reservation; the old covered paths
        // remain reentrant until their own original admission deadline.
        let id = self.sequence();
        self.groups.insert(
            id,
            Group {
                task: participant.task.clone(),
                paths: paths.clone(),
                deadline: None,
                window: participant.window,
                running: 0,
            },
        );
        Some(id)
    }
    fn collect_groups(&mut self) {
        self.groups
            .retain(|id, _| self.requests.values().any(|r| r.group == Some(*id)));
    }
}

// 保留可信工作区根的身份，根下只保守折叠相对路径。外部祖先（包括全盘 "/"）
// 必须仍是 repo 下所有目标的祖先，不能拿一个绝对键与另一个相对键比较。
fn conflict_key(root: &Path, path: &Path) -> PathBuf {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let (key, suffix) = path.strip_prefix(root).map_or_else(
            |_| (PathBuf::new(), path),
            |suffix| (root.to_owned(), suffix),
        );
        let mut key: PathBuf = key
            .components()
            .map(|c| c.as_os_str().to_ascii_lowercase())
            .collect();
        for component in suffix.components() {
            let text = component.as_os_str().to_string_lossy();
            if !text.is_ascii() {
                break;
            }
            key.push(text.to_ascii_lowercase());
        }
        key
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = root;
        path.to_owned()
    }
}

fn conflicts(a: &[PathBuf], b: &[PathBuf]) -> bool {
    a.iter()
        .any(|a| b.iter().any(|b| a.starts_with(b) || b.starts_with(a)))
}

impl Writes {
    // 调用方在同一个 Registry 锁内登记顺序、选择路径并预留祖先执行额度。
    pub fn register(
        &mut self,
        root: &Path,
        paths: Vec<PathBuf>,
        participant: Option<Participant>,
    ) -> u64 {
        let paths = Paths {
            conflicts: paths.iter().map(|p| conflict_key(root, p)).collect(),
            covered: paths,
        };
        let group = if paths.conflicts.is_empty() {
            None
        } else {
            self.group(&paths, participant.as_ref())
        };
        let id = self.sequence();
        self.requests.insert(
            id,
            Request {
                paths,
                running: false,
                participant,
                group,
            },
        );
        id
    }

    // 已封口的成员必须先重新排队，不能靠仍被其他资源阻塞的旧预约插队。
    pub fn refresh(&mut self, now: Instant) {
        if self.groups.is_empty() {
            return;
        }
        let expired: Vec<_> = self
            .requests
            .iter()
            .filter_map(|(&id, own)| {
                (!own.running
                    && own
                        .group
                        .and_then(|g| self.groups[&g].deadline)
                        .is_some_and(|d| now >= d))
                .then_some(id)
            })
            .collect();
        if expired.is_empty() {
            return;
        }
        for id in expired {
            let own = &self.requests[&id];
            let paths = own.paths.clone();
            let participant = own.participant.clone();
            let group = self.group(&paths, participant.as_ref());
            self.requests.get_mut(&id).unwrap().group = group;
        }
        self.collect_groups();
    }

    pub fn wake_at(&self, id: u64) -> Option<Instant> {
        self.requests[&id]
            .group
            .and_then(|g| self.groups[&g].deadline)
    }

    pub fn try_start(&mut self, id: u64, now: Instant) -> bool {
        let own = &self.requests[&id];
        let priority = own.group.unwrap_or(id);
        let paths = own
            .group
            .map_or(&own.paths.conflicts, |g| &self.groups[&g].paths.conflicts);
        let blocked = !own.paths.conflicts.is_empty()
            && self.requests.iter().any(|(&other, request)| {
                if other == id {
                    return false;
                }
                if own.group.is_some() && own.group == request.group {
                    return !own.participant.as_ref().is_some_and(|p| p.hook)
                        && !request.participant.as_ref().is_some_and(|p| p.hook)
                        && (request.running || other < id)
                        && conflicts(&own.paths.conflicts, &request.paths.conflicts);
                }
                let other_paths = request.group.map_or(&request.paths.conflicts, |g| {
                    &self.groups[&g].paths.conflicts
                });
                let group_running = request.group.is_some_and(|g| self.groups[&g].running != 0);
                (request.running || group_running || request.group.unwrap_or(other) < priority)
                    && conflicts(paths, other_paths)
            });
        if blocked {
            return false;
        }
        let group = own.group;
        self.requests.get_mut(&id).unwrap().running = true;
        if let Some(g) = group {
            let group = self.groups.get_mut(&g).unwrap();
            group.running += 1;
            group.deadline.get_or_insert(now + group.window);
        }
        true
    }

    pub fn remove(&mut self, id: u64) {
        let request = self.requests.remove(&id).expect("registered write request");
        if let Some(group) = request.group {
            if request.running {
                self.groups.get_mut(&group).unwrap().running -= 1;
            }
            self.collect_groups();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_root_conflicts_with_nested_repo_paths_and_disjoint_work_survives_unicode_parents() {
        let mut writes = Writes::default();
        let root = Path::new("/Users/测试/repo");
        let a = writes.register(root, vec![root.join("a")], None);
        let b = writes.register(root, vec![root.join("b")], None);
        let host = writes.register(root, vec!["/".into()], None);
        let now = Instant::now();
        assert!(writes.try_start(a, now));
        assert!(writes.try_start(b, now));
        assert!(!writes.try_start(host, now));
        writes.remove(a);
        assert!(!writes.try_start(host, now));
        writes.remove(b);
        assert!(writes.try_start(host, now));
        let nested = writes.register(root, vec![root.join("a")], None);
        assert!(!writes.try_start(nested, now));
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn conservative_unicode_conflict_does_not_grant_reentry_to_a_new_path() {
        let mut writes = Writes::default();
        let root = Path::new("/repo");
        let hook = Participant {
            task: "owner".into(),
            hook: true,
            window: Duration::from_secs(30),
        };
        let now = Instant::now();
        let first = writes.register(root, vec![root.join("甲")], Some(hook.clone()));
        assert!(writes.try_start(first, now));
        let foreign = writes.register(root, vec![root.to_owned()], None);
        assert!(!writes.try_start(foreign, now));
        let expanded = writes.register(root, vec![root.join("乙")], Some(hook.clone()));
        assert!(!writes.try_start(expanded, now));
        let covered = writes.register(root, vec![root.join("甲/input")], Some(hook));
        assert!(writes.try_start(covered, now));
        writes.remove(first);
        writes.remove(covered);
        assert!(writes.try_start(foreign, now));
        assert!(!writes.try_start(expanded, now));
        writes.remove(foreign);
        assert!(writes.try_start(expanded, now));
    }

    #[test]
    fn disjoint_writes_pass_a_blocked_writer_but_conflicting_writes_are_fifo() {
        let mut writes = Writes::default();
        let root = Path::new("/repo");
        let first = writes.register(root, vec!["/repo/a/one".into()], None);
        let enclosing = writes.register(root, vec!["/repo/a".into()], None);
        let disjoint = writes.register(root, vec!["/repo/b/two".into()], None);
        let later = writes.register(root, vec!["/repo/a/two".into()], None);
        let now = Instant::now();
        assert!(writes.try_start(first, now));
        assert!(!writes.try_start(enclosing, now));
        assert!(writes.try_start(disjoint, now));
        assert!(!writes.try_start(later, now));
        writes.remove(first);
        assert!(!writes.try_start(later, now));
        assert!(writes.try_start(enclosing, now));
        assert!(!writes.try_start(later, now));
        writes.remove(enclosing);
        assert!(writes.try_start(later, now));
    }

    #[test]
    fn cancelling_a_waiter_releases_its_entire_multi_path_reservation() {
        let mut writes = Writes::default();
        let root = Path::new("/repo");
        let first = writes.register(root, vec!["/repo/a".into()], None);
        let waiting = writes.register(root, vec!["/repo/a".into(), "/repo/b".into()], None);
        let other = writes.register(root, vec!["/repo/b".into()], None);
        let now = Instant::now();
        assert!(writes.try_start(first, now));
        assert!(!writes.try_start(waiting, now));
        assert!(!writes.try_start(other, now));
        writes.remove(waiting);
        assert!(writes.try_start(other, now));
    }
}
