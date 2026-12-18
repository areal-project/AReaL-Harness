//! 仅负责唤醒。退出状态和清理证明仍由原有 try_wait、父进程核对和回执路径决定。
use std::{
    fs::File,
    io,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    ptr,
    time::Duration,
};
use tokio::{io::unix::AsyncFd, time::Instant};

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

pub(super) struct Events {
    queue: AsyncFd<OwnedFd>,
    children: tokio::signal::unix::Signal,
    writes: Writes,
}

struct Writes {
    next_write_check: Instant,
    pending_write: bool,
}

impl Events {
    pub(super) fn new(parent: Option<u32>, log: Option<&File>) -> io::Result<Self> {
        let children = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())?;
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = unsafe { OwnedFd::from_raw_fd(fd) };
        let register = |ident, filter, fflags| -> io::Result<()> {
            let event = libc::kevent {
                ident,
                filter,
                flags: libc::EV_ADD | libc::EV_CLEAR,
                fflags,
                data: 0,
                udata: ptr::null_mut(),
            };
            retry_kevent(|| unsafe {
                libc::kevent(fd, &event, 1, ptr::null_mut(), 0, ptr::null())
            })?;
            Ok(())
        };
        if let Some(pid) = parent {
            register(pid as usize, libc::EVFILT_PROC, libc::NOTE_EXIT)?;
        }
        if let Some(file) = log {
            register(
                file.as_raw_fd() as usize,
                libc::EVFILT_VNODE,
                libc::NOTE_WRITE,
            )?;
        }
        Ok(Self {
            // OwnedFd 独占队列，注册期间描述符不会被替换或关闭。
            queue: unsafe {
                AsyncFd::register_with_interest(queue, tokio::io::Interest::READABLE)?
            },
            children,
            writes: Writes {
                next_write_check: Instant::now(),
                pending_write: false,
            },
        })
    }

    pub(super) async fn changed(&mut self) -> io::Result<()> {
        tokio::select! {
            signal = self.children.recv() => match signal {
                Some(()) => Ok(()),
                None => Err(io::ErrorKind::BrokenPipe.into()),
            },
            result = self.writes.wait(&self.queue) => result,
        }
    }
}

impl Writes {
    async fn wait(&mut self, queue: &AsyncFd<OwnedFd>) -> io::Result<()> {
        loop {
            // 密集写入只合并日志检查，尾批仍有定时唤醒。退出信号和父进程事件不受限频影响。
            if self.pending_write && Instant::now() >= self.next_write_check {
                self.pending_write = false;
                self.next_write_check = Instant::now() + Duration::from_millis(250);
                return Ok(());
            }
            tokio::select! {
                result = drain(queue) => {
                    if result? { return Ok(()); }
                    self.pending_write = true;
                },
                _ = tokio::time::sleep_until(self.next_write_check), if self.pending_write => {}
            }
        }
    }
}

// 排空同一批就绪事件后再清除就绪位，任何进程退出均优先于合并日志写入。
async fn drain(queue: &AsyncFd<OwnedFd>) -> io::Result<bool> {
    let zero = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    loop {
        let mut ready = queue.readable().await?;
        let mut received = false;
        let mut exited = false;
        loop {
            let mut event = std::mem::MaybeUninit::uninit();
            let count = retry_kevent(|| unsafe {
                libc::kevent(
                    queue.as_raw_fd(),
                    ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    &zero,
                )
            })?;
            if count == 0 {
                ready.clear_ready();
                if received {
                    return Ok(exited);
                }
                break;
            }
            received = true;
            // kevent 返回正数时才读取内核写入的记录。
            let event = unsafe { event.assume_init() };
            if event.flags & libc::EV_ERROR != 0 {
                return Err(io::Error::from_raw_os_error(event.data as i32));
            }
            exited |= event.filter == libc::EVFILT_PROC;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    use tokio::time::timeout;

    #[tokio::test]
    async fn append_writes_are_drained_and_last_batch_is_checked() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut writer = File::options().append(true).open(file.path()).unwrap();
        let mut events = Events::new(None, Some(file.as_file())).unwrap();
        writer.write_all(b"first").unwrap();
        timeout(Duration::from_secs(2), events.writes.wait(&events.queue))
            .await
            .unwrap()
            .unwrap();
        assert!(!events.writes.pending_write);
        assert!(futures_util::poll!(Box::pin(drain(&events.queue))).is_pending());
        let deadline = events.writes.next_write_check;
        writer.write_all(b"last").unwrap();
        timeout(Duration::from_secs(2), events.writes.wait(&events.queue))
            .await
            .unwrap()
            .unwrap();
        assert!(Instant::now() >= deadline);
        assert!(!events.writes.pending_write);
    }

    #[tokio::test]
    async fn process_filter_reports_exit_independently_of_sigchld() {
        let mut child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let events = Events::new(Some(child.id()), None).unwrap();
        drop(child.stdin.take());
        assert!(
            timeout(Duration::from_secs(2), drain(&events.queue))
                .await
                .unwrap()
                .unwrap()
        );
        assert!(child.wait().unwrap().success());
    }

    #[tokio::test]
    async fn sigchld_wakes_without_process_or_log_filters() {
        let mut events = Events::new(None, None).unwrap();
        let mut child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        drop(child.stdin.take());
        timeout(Duration::from_secs(2), events.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(child.wait().unwrap().success());
    }
}
