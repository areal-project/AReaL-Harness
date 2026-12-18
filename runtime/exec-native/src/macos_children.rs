use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    time::Duration,
};

const MAX_TRACKED: usize = 4096;

// XNU 的 proc_info_private.h 固定了该 ABI；libc 尚未提供对应绑定。
// 唯一 ID 查询不要求同用户权限，exec setuid 程序时仍可核对同一进程及父身份。
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info_private.h
const PROC_PIDUNIQIDENTIFIERINFO: i32 = 17;
#[repr(C)]
struct Identity {
    executable_uuid: [u8; 16],
    unique_id: u64,
    parent_unique_id: u64,
    id_version: i32,
    original_parent_id_version: i32,
    reserved: [u64; 2],
}
const _: () = assert!(std::mem::size_of::<Identity>() == 56);

fn inspect(pid: i32) -> io::Result<Option<Identity>> {
    let mut info = std::mem::MaybeUninit::<Identity>::uninit();
    let size = std::mem::size_of_val(&info) as i32;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            PROC_PIDUNIQIDENTIFIERINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if read == size {
        Ok(Some(unsafe { info.assume_init() }))
    } else {
        let error = io::Error::last_os_error();
        if read == 0 && error.raw_os_error() == Some(libc::ESRCH) {
            Ok(None)
        } else {
            Err(io::Error::other(format!(
                "cannot inspect process {pid}: {error}"
            )))
        }
    }
}

fn children(pid: i32) -> io::Result<Vec<i32>> {
    let mut result = vec![0i32; 64];
    loop {
        let count = unsafe {
            *libc::__error() = 0;
            libc::proc_listchildpids(
                pid,
                result.as_mut_ptr().cast(),
                std::mem::size_of_val(result.as_slice()) as i32,
            )
        };
        let error = io::Error::last_os_error();
        if count < 0 || (count == 0 && !matches!(error.raw_os_error(), Some(0 | libc::ESRCH))) {
            return Err(error);
        }
        if (count as usize) < result.len() {
            result.truncate(count as usize);
            return Ok(result);
        }
        if result.len() >= MAX_TRACKED {
            return Err(io::Error::other("descendant tracking capacity exceeded"));
        }
        result.resize(result.len() * 2, 0);
    }
}

fn retry_kevent(mut call: impl FnMut() -> libc::c_int) -> io::Result<libc::c_int> {
    loop {
        let count = call();
        if count >= 0 {
            return Ok(count);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

// 先监听 fork 再枚举子进程，避免扫描与休眠之间漏掉新分支。事件只用于唤醒，
// 进程归属仍以 observe 的父子唯一 ID 核验为准。系统拒绝监听时保留原轮询。
struct ProcessEvents(tokio::io::unix::AsyncFd<OwnedFd>);

impl ProcessEvents {
    fn new() -> io::Result<Self> {
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
        // OwnedFd 独占描述符，直到 AsyncFd 注销后才会关闭。
        Ok(Self(unsafe {
            tokio::io::unix::AsyncFd::register_with_interest(fd, tokio::io::Interest::READABLE)?
        }))
    }

    fn watch(&self, pid: i32) -> io::Result<()> {
        let change = libc::kevent {
            ident: pid as _,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_CLEAR,
            fflags: libc::NOTE_FORK | libc::NOTE_EXIT,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        retry_kevent(|| unsafe {
            libc::kevent(
                self.0.as_raw_fd(),
                &change,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        })?;
        Ok(())
    }

    async fn changed(&self) -> io::Result<()> {
        loop {
            let mut ready = self.0.readable().await?;
            let mut events = [std::mem::MaybeUninit::<libc::kevent>::uninit(); 32];
            let timeout = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            let n = retry_kevent(|| unsafe {
                libc::kevent(
                    self.0.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    events.as_mut_ptr().cast(),
                    events.len() as _,
                    &timeout,
                )
            })?;
            if n > 0 {
                return Ok(());
            }
            ready.clear_ready();
        }
    }
}

pub struct Descendants {
    events: Option<ProcessEvents>,
    fallback_deadline: Option<tokio::time::Instant>,
    known: HashMap<i32, u64>,
}

impl Descendants {
    pub fn new(leader: i32) -> io::Result<Self> {
        let mut known = HashMap::new();
        if let Some(info) = inspect(leader)? {
            known.insert(leader, info.unique_id);
        }
        let events = ProcessEvents::new()
            .ok()
            .filter(|events| events.watch(leader).is_ok());
        Ok(Self {
            known,
            events,
            fallback_deadline: None,
        })
    }

    pub async fn changed(&mut self, fallback: Duration) {
        if let Some(events) = &self.events {
            if events.changed().await.is_ok() {
                return;
            }
            self.events = None;
        }
        // 输出分支可反复取消本次等待。只在实际扫描后才开始计算下一轮期限。
        let deadline = *self
            .fallback_deadline
            .get_or_insert_with(|| tokio::time::Instant::now() + fallback);
        tokio::time::sleep_until(deadline).await;
    }

    pub fn observe(&mut self) -> io::Result<()> {
        self.fallback_deadline = None;
        let mut pending: VecDeque<_> = self.known.keys().copied().collect();
        let mut visited = HashSet::new();
        while let Some(pid) = pending.pop_front() {
            if !visited.insert(pid) {
                continue;
            }
            let Some(info) = inspect(pid)? else {
                self.known.remove(&pid);
                continue;
            };
            if self.known.get(&pid) != Some(&info.unique_id) {
                self.known.remove(&pid);
                continue;
            }
            let child_pids = children(pid)?;
            if inspect(pid)?.map(|info| info.unique_id) != self.known.get(&pid).copied() {
                continue;
            }
            for child in child_pids {
                if let Some(info) = inspect(child)? {
                    if Some(&info.parent_unique_id) != self.known.get(&pid) {
                        continue;
                    }
                    if self.known.len() >= MAX_TRACKED && !self.known.contains_key(&child) {
                        return Err(io::Error::other("descendant tracking capacity exceeded"));
                    }
                    if self.known.insert(child, info.unique_id) != Some(info.unique_id)
                        && let Some(events) = &self.events
                        && let Err(error) = events.watch(child)
                        && error.raw_os_error() != Some(libc::ESRCH)
                    {
                        self.events = None;
                    }
                    pending.push_back(child);
                }
            }
        }
        Ok(())
    }

    fn signal(&self) -> io::Result<bool> {
        let mut delivered = false;
        for (&pid, identity) in &self.known {
            if let Some(info) = inspect(pid)?
                && info.unique_id == *identity
            {
                if unsafe { libc::kill(pid, libc::SIGKILL) } == 0 {
                    delivered = true;
                    continue;
                }
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(error);
                }
            }
        }
        Ok(delivered)
    }

    pub async fn finish(&mut self) -> io::Result<bool> {
        let mut delivered = false;
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                self.observe()?;
                if self.known.is_empty() {
                    return Ok(delivered);
                }
                delivered |= self.signal()?;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| io::Error::other("observed descendants did not exit"))?
    }
}

impl Drop for Descendants {
    fn drop(&mut self) {
        let _ = self.signal();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fallback_observes_fork_despite_continuous_output() {
        use std::io::Write;
        let mut leader = std::process::Command::new("/bin/sh")
            .args(["-c", "read line; sleep 2 & read line"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut tree = Descendants::new(leader.id() as i32).unwrap();
        tree.events = None;
        tree.observe().unwrap();
        let mut input = leader.stdin.take().unwrap();
        input.write_all(b"go\n").unwrap();
        let mut output = tokio::time::interval(Duration::from_millis(5));
        let scan = tokio::time::timeout(Duration::from_millis(250), async {
            loop {
                tokio::select! {
                    _ = output.tick() => {},
                    _ = tree.changed(Duration::from_millis(50)) => {
                        tree.observe().unwrap();
                        if tree.known.len() > 1 { break; }
                    }
                }
            }
        })
        .await;
        drop(input);
        leader.wait().unwrap();
        let cleaned = tree.finish().await.unwrap();
        assert!(scan.is_ok(), "continuous output starved descendant scan");
        assert!(cleaned, "fork escaped after its parent exited");
    }

    #[tokio::test]
    async fn idle_tree_sleeps_until_a_fork() {
        use std::io::Write;
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "read line; sleep 5 & wait"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut tree = Descendants::new(child.id() as i32).unwrap();
        tree.observe().unwrap();
        assert!(
            tokio::time::timeout(
                Duration::from_millis(80),
                tree.changed(Duration::from_millis(10))
            )
            .await
            .is_err()
        );
        child.stdin.take().unwrap().write_all(b"go\n").unwrap();
        tokio::time::timeout(Duration::from_secs(2), tree.changed(Duration::from_secs(5)))
            .await
            .unwrap();
        tree.observe().unwrap();
        assert!(tree.known.len() > 1);
        tree.signal().unwrap();
        child.wait().unwrap();
        tree.finish().await.unwrap();
    }

    #[tokio::test]
    async fn changed_identity_is_never_signalled() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("10")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let mut descendants = Descendants::new(pid).unwrap();
        *descendants.known.get_mut(&pid).unwrap() += 1;
        descendants.signal().unwrap();
        descendants.finish().await.unwrap();
        let survived = child.try_wait().unwrap().is_none();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(survived);
    }
}
