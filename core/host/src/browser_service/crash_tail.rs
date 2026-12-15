//! 不收集任意 stderr 原文，只记录最近 32 行的固定原因码。
use std::{
    collections::VecDeque,
    io::{BufReader, Read, Write},
    process::ChildStderr,
    sync::mpsc::{Receiver, sync_channel},
    time::Duration,
};

const LIMIT: usize = 32;
const STDERR_MARKERS: &[&str] = &[
    "EACCES",
    "EPERM",
    "ENOENT",
    "ENOMEM",
    "ENOSPC",
    "EMFILE",
    "EPIPE",
    "EADDRINUSE",
    "Unavailable",
    "PermissionDenied",
    "ResourceExhausted",
    "ERR_ACCESS_DENIED",
    "MODULE_NOT_FOUND",
    "SyntaxError",
    "TypeError",
];

pub(super) fn startup_failed() {
    report("provider", "startup", "empty");
}

fn report(component: &str, stage: &str, codes: &str) {
    let _ = writeln!(
        std::io::stderr().lock(),
        "{} Browser failure: diagnosticId={} component={component} stage={stage} tail={codes}",
        crate::log_timestamp(),
        super::uuid()
    );
}

fn record(tail: &mut VecDeque<&'static str>, line: &[u8]) {
    if line.is_empty() {
        return;
    }
    let text = String::from_utf8_lossy(line);
    // Worker 失败时 Provider 仍可健康运行。仅转发严格匹配私有格式的原因码。
    if let Some((stage, codes)) = text
        .strip_prefix("browser-worker ")
        .and_then(|v| v.split_once(' '))
        && matches!(stage, "startup" | "exit" | "crash")
        && codes.split(',').count() <= LIMIT
        && codes
            .split(',')
            .all(|c| STDERR_MARKERS.contains(&c) || matches!(c, "redacted" | "empty"))
    {
        report("worker", stage, codes);
        return;
    }
    let code = text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .find_map(|token| STDERR_MARKERS.iter().copied().find(|&code| code == token))
        .unwrap_or("redacted");
    if tail.len() == LIMIT {
        tail.pop_front();
    }
    tail.push_back(code);
}

pub(super) struct CrashTail(Receiver<String>);

impl CrashTail {
    pub fn drain(stderr: ChildStderr) -> std::io::Result<Self> {
        let (tx, rx) = sync_channel(1);
        std::thread::Builder::new()
            .name("browser-stderr".into())
            .spawn(move || {
                let mut tail = VecDeque::with_capacity(LIMIT);
                let mut line = Vec::with_capacity(1024);
                for byte in BufReader::new(stderr).bytes().map_while(Result::ok) {
                    if byte == b'\n' {
                        record(&mut tail, &line);
                        line.clear();
                    } else if line.len() < 1024 {
                        line.push(byte);
                    }
                }
                record(&mut tail, &line);
                let _ = tx.send(tail.make_contiguous().join(","));
            })?;
        Ok(Self(rx))
    }

    pub fn finish(&self, failure: Option<&str>) {
        // 即使后代意外继承管道也不能卡住 Host 的停止和租约处理。
        let tail = self
            .0
            .recv_timeout(Duration::from_millis(250))
            .unwrap_or_default();
        if let Some(stage) = failure {
            report(
                "provider",
                stage,
                if tail.is_empty() { "empty" } else { &tail },
            );
        }
    }
}
