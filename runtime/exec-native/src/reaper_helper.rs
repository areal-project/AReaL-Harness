use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    os::{
        fd::FromRawFd,
        unix::{ffi::OsStringExt, process::CommandExt},
    },
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

static STOPPING: AtomicBool = AtomicBool::new(false);

extern "C" fn stop(_: libc::c_int) {
    STOPPING.store(true, Ordering::Relaxed);
}

struct Receipt(Option<File>);

impl Receipt {
    fn write(&mut self, message: &str) {
        if let Some(file) = &mut self.0 {
            let line: String = message
                .chars()
                .take(200)
                .map(|character| {
                    if matches!(character, '\n' | '\r') {
                        ' '
                    } else {
                        character
                    }
                })
                .collect();
            let _ = writeln!(file, "{line}");
        }
    }

    fn finish(&mut self, message: &str) {
        self.write(message);
        self.0.take();
    }
}

fn children() -> io::Result<Vec<i32>> {
    std::fs::read_to_string(format!("/proc/self/task/{}/children", std::process::id()))?
        .split_whitespace()
        .map(|pid| {
            pid.parse()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
        })
        .collect()
}

fn setup(filter: i32, arguments: i32, subreaper: bool) -> io::Result<()> {
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = stop as *const () as usize;
        libc::sigemptyset(&mut action.sa_mask);
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            if libc::sigaction(signal, &action, std::ptr::null_mut()) < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        action.sa_sigaction = libc::SIG_DFL;
        if libc::sigaction(libc::SIGCHLD, &action, std::ptr::null_mut()) < 0
            || (subreaper && libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) < 0)
        {
            return Err(io::Error::last_os_error());
        }
    }
    // Only bwrap receives the seccomp filter and sealed --args descriptor.
    for entry in std::fs::read_dir("/proc/self/fd")? {
        let entry = entry?;
        let descriptor: i32 = entry
            .file_name()
            .to_string_lossy()
            .parse()
            .map_err(io::Error::other)?;
        if descriptor < 3 {
            continue;
        }
        let flags = if filter >= 0 && (descriptor == filter || descriptor == arguments) {
            0
        } else {
            libc::FD_CLOEXEC
        };
        if unsafe { libc::fcntl(descriptor, libc::F_SETFD, flags) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    children()?;
    Ok(())
}

fn supervise(leader: i32, control: i32, receipt: &mut Receipt, detach: bool) -> i32 {
    let mut leader_status = None;
    let mut background_descendants_signalled = false;
    let mut failure = None;
    let mut deadline = None;
    loop {
        loop {
            let mut status = 0;
            let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if pid == 0 {
                break;
            }
            if pid < 0 {
                let error = io::Error::last_os_error();
                match error.raw_os_error() {
                    Some(libc::EINTR) => continue,
                    Some(libc::ECHILD) => {
                        if let Some(message) = failure {
                            receipt.finish(&format!("ERROR {message}"));
                            return 1;
                        }
                        if let Some(status) = leader_status {
                            let kind = if background_descendants_signalled {
                                "OK_SIGNALLED"
                            } else {
                                "OK"
                            };
                            receipt.finish(&format!("{kind} {status}"));
                            return 0;
                        }
                        receipt.finish("ERROR execution ended without a leader status");
                        return 1;
                    }
                    _ => {
                        failure.get_or_insert_with(|| format!("cannot wait owned child: {error}"));
                        STOPPING.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
            if pid == leader {
                leader_status = Some(status);
                if detach && !STOPPING.load(Ordering::Relaxed) && failure.is_none() {
                    receipt.finish(&format!("OK {status}"));
                    return 0;
                }
                STOPPING.store(true, Ordering::Relaxed);
            }
        }
        if !STOPPING.load(Ordering::Relaxed) {
            let mut descriptor = libc::pollfd {
                fd: control,
                events: libc::POLLIN,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut descriptor, 1, 20) };
            if ready > 0 {
                STOPPING.store(true, Ordering::Relaxed);
            } else if ready < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                failure.get_or_insert_with(|| {
                    format!("control pipe failed: {}", io::Error::last_os_error())
                });
                STOPPING.store(true, Ordering::Relaxed);
            }
        }
        if !STOPPING.load(Ordering::Relaxed) {
            continue;
        }
        let until = *deadline.get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
        if detach {
            if unsafe { libc::kill(-leader, libc::SIGKILL) } == 0 && leader_status.is_some() {
                background_descendants_signalled = true;
            }
            if leader_status.is_none() {
                let _ = unsafe { libc::kill(leader, libc::SIGKILL) };
            }
        }
        let owned = children().unwrap_or_else(|error| {
            failure.get_or_insert_with(|| format!("cannot enumerate adopted children: {error}"));
            if leader_status.is_none() {
                vec![leader]
            } else {
                Vec::new()
            }
        });
        for pid in owned {
            if unsafe { libc::kill(pid, libc::SIGKILL) } < 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    failure.get_or_insert_with(|| format!("cannot stop owned child: {error}"));
                }
            } else if leader_status.is_some() {
                background_descendants_signalled = true;
            }
        }
        if Instant::now() >= until {
            let message = failure.get_or_insert_with(|| {
                "owned descendants did not exit before cleanup deadline".to_owned()
            });
            receipt.finish(&format!("ERROR {message}"));
        }
        std::thread::sleep(Duration::from_millis(if receipt.0.is_some() {
            10
        } else {
            100
        }));
    }
}

pub fn run() -> i32 {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let descriptor = |index: usize| args.get(index)?.to_str()?.parse::<i32>().ok();
    let (Some(control), Some(receipt), Some(mode), Some(filter), Some(arguments), Some(argc)) = (
        descriptor(0),
        descriptor(1),
        descriptor(2),
        descriptor(3),
        descriptor(4),
        descriptor(5),
    ) else {
        return 1;
    };
    if control < 3
        || receipt < 3
        || control == receipt
        || !matches!(mode, 0..=2)
        || (filter != -1 && filter < 3)
        || filter == control
        || filter == receipt
        || arguments < 3
        || arguments == control
        || arguments == receipt
        || arguments == filter
        || argc < 1
        || args.len() != 6
    {
        return 1;
    }
    let tty = i32::from(mode == 1);
    let detach = mode == 2;
    let _control = unsafe { File::from_raw_fd(control) };
    let mut receipt = Receipt(Some(unsafe { File::from_raw_fd(receipt) }));
    let result = (|| {
        let mut bytes = Vec::new();
        let mut file = unsafe { File::from_raw_fd(arguments) };
        (&mut file)
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 16 * 1024 * 1024 || bytes.last() != Some(&0) || bytes.len() < 2 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid execution arguments",
            ));
        }
        let argv: Vec<_> = bytes[..bytes.len() - 1]
            .split(|byte| *byte == 0)
            .map(|argument| std::ffi::OsString::from_vec(argument.to_vec()))
            .collect();
        let (argv, extra) = argv
            .split_at_checked(argc as usize)
            .ok_or_else(|| io::Error::other("invalid command length"))?;
        setup(filter, arguments, !detach)?;
        let mut command = Command::new(&argv[0]);
        if filter >= 0 {
            let offset = argv.iter().map(|arg| arg.len() + 1).sum::<usize>();
            file.seek(SeekFrom::Start(offset as u64))?;
            command.arg("--args").arg(arguments.to_string());
        } else {
            let (pairs, []) = extra.as_chunks::<2>() else {
                return Err(io::Error::other("invalid child environment"));
            };
            command.envs(pairs.iter().map(|[key, value]| (key, value)));
        }
        command.args(&argv[1..]);
        unsafe {
            command.pre_exec(move || {
                if libc::setsid() < 0 || (tty == 1 && libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0) {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        command.spawn()
    })();
    let child = match result {
        Ok(child) => child,
        Err(error) => {
            receipt.finish(&format!("START_FAILED {error}"));
            return 1;
        }
    };
    receipt.write("STARTED");
    for descriptor in [0, 1, 2, filter]
        .into_iter()
        .filter(|descriptor| *descriptor >= 0)
    {
        unsafe {
            libc::close(descriptor);
        }
    }
    supervise(child.id() as i32, control, &mut receipt, detach)
}
