//! 仅负责唤醒。退出状态和清理证明仍由原有 try_wait、父进程核对和回执路径决定。
use std::{
    fs::File,
    io,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    ptr,
};
use tokio::io::unix::AsyncFd;

pub(super) struct Events {
    queue: AsyncFd<OwnedFd>,
    children: tokio::signal::unix::Signal,
}

impl Events {
    pub(super) fn new(parent: Option<u32>, log: Option<&File>) -> io::Result<Self> {
        let children = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())?;
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = unsafe { OwnedFd::from_raw_fd(fd) };
        let register = |ident, filter, fflags| {
            let event = libc::kevent {
                ident,
                filter,
                flags: libc::EV_ADD | libc::EV_CLEAR,
                fflags,
                data: 0,
                udata: ptr::null_mut(),
            };
            if unsafe { libc::kevent(fd, &event, 1, ptr::null_mut(), 0, ptr::null()) } < 0 {
                return Err(io::Error::last_os_error());
            }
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
        })
    }

    pub(super) async fn changed(&mut self) -> io::Result<()> {
        loop {
            let mut ready = tokio::select! {
                _ = self.children.recv() => return Ok(()),
                ready = self.queue.readable() => ready?,
            };
            let result = ready.try_io(|queue| {
                let mut event = std::mem::MaybeUninit::uninit();
                let zero = libc::timespec {
                    tv_sec: 0,
                    tv_nsec: 0,
                };
                match unsafe {
                    libc::kevent(
                        queue.as_raw_fd(),
                        ptr::null(),
                        0,
                        event.as_mut_ptr(),
                        1,
                        &zero,
                    )
                } {
                    -1 => Err(io::Error::last_os_error()),
                    0 => Err(io::ErrorKind::WouldBlock.into()),
                    _ => Ok(()),
                }
            });
            if let Ok(result) = result {
                return result;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, time::Duration};

    #[tokio::test]
    async fn idle_watcher_wakes_for_log_and_process_exit() {
        let mut log = tempfile::tempfile().unwrap();
        let mut child = std::process::Command::new("/bin/cat")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut events = Events::new(Some(child.id()), Some(&log)).unwrap();
        assert!(futures_util::poll!(Box::pin(events.changed())).is_pending());
        log.write_all(b"diagnostic").unwrap();
        tokio::time::timeout(Duration::from_secs(2), events.changed())
            .await
            .unwrap()
            .unwrap();
        drop(child.stdin.take());
        tokio::time::timeout(Duration::from_secs(2), events.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(child.wait().unwrap().success());
    }
}
