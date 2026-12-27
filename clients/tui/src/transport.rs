//! 连接故障只记录本端实际观察到的分类，不能从掉线推断 Turn 的终态或取消者。
use areal_protocol::local::{WsCloseClass, WsFailure};
use serde_json::json;
use std::{
    fmt, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{OnceLock, mpsc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio_tungstenite::tungstenite::{
    Error,
    error::{CapacityError, ProtocolError},
    protocol::CloseFrame,
};

#[derive(Clone, Copy, Debug)]
pub(super) struct Failure {
    code: &'static str,
    operation: &'static str,
    detail: &'static str,
    close_code: Option<u16>,
    observed_at_ms: Option<u64>,
    measurement: Option<Measurement>,
}

#[derive(Clone, Copy, Debug)]
enum Measurement {
    Message { bytes: usize, limit: usize },
    Queue { capacity: usize },
}

impl Failure {
    pub(super) fn new(code: &'static str, operation: &'static str, detail: &'static str) -> Self {
        Self {
            code,
            operation,
            detail,
            close_code: None,
            observed_at_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .and_then(|time| time.as_millis().try_into().ok()),
            measurement: None,
        }
    }

    pub(super) fn queue_full(capacity: usize) -> Self {
        Self {
            measurement: Some(Measurement::Queue { capacity }),
            ..Self::new("event_stream_closed", "dispatch", "event_queue_full")
        }
    }

    pub(super) fn peer_closed(frame: Option<&CloseFrame>) -> Self {
        let close_code = frame.map(|frame| u16::from(frame.code));
        let class = WsCloseClass::peer(close_code, frame.map(|frame| frame.reason.as_str()));
        Self {
            close_code,
            ..Self::new(class.code, "read", class.detail)
        }
    }

    pub(super) fn websocket(operation: &'static str, error: &Error) -> Self {
        let cause = match error {
            Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => WsFailure::NoHandshake,
            Error::Io(e) => match e.kind() {
                io::ErrorKind::UnexpectedEof => WsFailure::UnexpectedEof,
                io::ErrorKind::ConnectionReset => WsFailure::Reset,
                io::ErrorKind::ConnectionRefused => WsFailure::Refused,
                io::ErrorKind::ConnectionAborted => WsFailure::Aborted,
                io::ErrorKind::BrokenPipe => WsFailure::BrokenPipe,
                io::ErrorKind::TimedOut => WsFailure::IoTimeout,
                _ => WsFailure::Io,
            },
            Error::Capacity(_) => WsFailure::Capacity,
            Error::WriteBufferFull(_) => WsFailure::WriteBufferFull,
            Error::Protocol(_) => WsFailure::Protocol,
            Error::Utf8(_) => WsFailure::Utf8,
            Error::ConnectionClosed | Error::AlreadyClosed => WsFailure::Closed,
            Error::Http(_) | Error::HttpFormat(_) => WsFailure::HandshakeRejected,
            _ => WsFailure::Other,
        };
        let class = WsCloseClass::failure(operation, cause);
        let mut failure = Self::new(class.code, operation, class.detail);
        if let Error::Capacity(CapacityError::MessageTooLong { size, max_size }) = error {
            failure.measurement = Some(Measurement::Message {
                bytes: *size,
                limit: *max_size,
            });
        }
        failure
    }

    pub(super) fn timeout(operation: &'static str) -> Self {
        let class = WsCloseClass::failure(operation, WsFailure::Timeout);
        Self::new(class.code, operation, class.detail)
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Core transport error: {} ({}: {}",
            self.code, self.operation, self.detail
        )?;
        if let Some(code) = self.close_code {
            write!(f, ", close code {code}")?;
        }
        match self.measurement {
            Some(Measurement::Message { bytes, limit }) => write!(f, ", {bytes} bytes > {limit}")?,
            Some(Measurement::Queue { capacity }) => write!(f, ", queue capacity {capacity}")?,
            None => {}
        }
        write!(f, ")")
    }
}
impl std::error::Error for Failure {}

#[derive(Default)]
pub(super) struct Diagnostics {
    path: Option<PathBuf>,
    reported: bool,
}

impl Diagnostics {
    pub(super) fn from_env() -> Self {
        Self::at(std::env::var_os("AREAL_TRANSPORT_DIAGNOSTICS").map(PathBuf::from))
    }

    pub(super) fn at(path: Option<PathBuf>) -> Self {
        Self {
            path,
            reported: false,
        }
    }

    pub(super) fn report(&mut self, failure: Failure) -> Failure {
        if !self.reported {
            self.reported = true;
            if let Some(path) = &self.path {
                append_best_effort(path.clone(), failure);
            }
        }
        failure
    }
}

type Job = (PathBuf, Failure, mpsc::Sender<()>);

fn append_best_effort(path: PathBuf, failure: Failure) {
    // 即使诊断目录所在文件系统失去响应，也不阻止 TUI 返回原错误；重连共用一个有界写入者。
    static WRITER: OnceLock<Option<mpsc::SyncSender<Job>>> = OnceLock::new();
    let writer = WRITER.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<Job>(4);
        std::thread::Builder::new()
            .name("tui-diagnostics".into())
            .spawn(move || {
                for (path, failure, done) in rx {
                    let _ = append(&path, failure);
                    let _ = done.send(());
                }
            })
            .ok()
            .map(|_| tx)
    });
    if let Some(writer) = writer {
        let (done, written) = mpsc::channel();
        if writer.try_send((path, failure, done)).is_ok() {
            let _ = written.recv_timeout(Duration::from_millis(150));
        }
    }
}

fn append(path: &Path, failure: Failure) -> io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    opts.append(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let original = fs::symlink_metadata(path)?;
            if !original.is_file() {
                return Ok(());
            }
            let f = fs::OpenOptions::new().append(true).open(path)?;
            let opened = f.metadata()?;
            if !opened.is_file() {
                return Ok(());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if opened.nlink() != 1
                    || (original.dev(), original.ino()) != (opened.dev(), opened.ino())
                {
                    return Ok(());
                }
            }
            f
        }
        Err(e) => return Err(e),
    };
    let mut line = json!({"schema":"areal.transport-event/v1","code":failure.code,
                          "operation":failure.operation,"detail":failure.detail});
    if let Some(code) = failure.close_code {
        line["closeCode"] = json!(code);
    }
    if let Some(at) = failure.observed_at_ms {
        line["observedAtMs"] = json!(at);
    }
    match failure.measurement {
        Some(Measurement::Message { bytes, limit }) => {
            line["messageBytes"] = json!(bytes);
            line["limitBytes"] = json!(limit);
        }
        Some(Measurement::Queue { capacity }) => line["queueCapacity"] = json!(capacity),
        None => {}
    }
    let mut bytes = line.to_string().into_bytes();
    bytes.push(b'\n');
    file.write_all(&bytes)
}
