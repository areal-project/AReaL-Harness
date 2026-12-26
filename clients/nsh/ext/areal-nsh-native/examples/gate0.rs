//! 隔离验证专用。父进程通过私有管道调用与原生应用相同的桥，不在命令行传票据。
use areal_nsh_native::SessionBridge;
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    sync::Arc,
    task::{Context, Poll, Wake},
    thread,
};
struct Signal(thread::Thread);
impl Wake for Signal {
    fn wake(self: Arc<Self>) {
        self.0.unpark()
    }
}
fn wait<T>(f: impl Future<Output = T>) -> T {
    let waker = Arc::new(Signal(thread::current())).into();
    let mut ctx = Context::from_waker(&waker);
    let mut f = std::pin::pin!(f);
    loop {
        match f.as_mut().poll(&mut ctx) {
            Poll::Ready(result) => return result,
            Poll::Pending => thread::park(),
        }
    }
}
fn invoke(b: &mut SessionBridge, v: &Value) -> Result<Value, String> {
    let arg = |n: usize| v[n].as_str().expect("argument").to_string();
    let num = |n: usize| v[n].as_u64().unwrap().try_into().unwrap();
    Ok(match v[0].as_str().unwrap() {
        "connectHost" => json!(wait(SessionBridge::connect_host())?),
        "confirmSurfaceParent" => json!(SessionBridge::confirm_surface_parent(arg(1), arg(2))),
        "releaseNativeParent" => {
            SessionBridge::release_native_parent(arg(1));
            Value::Null
        }
        "localSettings" => json!(wait(SessionBridge::local_settings(
            arg(1),
            arg(2),
            arg(3),
            arg(4),
            arg(5)
        ))?),
        "installSession" => {
            b.install_session(arg(1), arg(2), arg(3))?;
            Value::Null
        }
        "installCommitRows" => {
            b.install_commit_rows(num(1), arg(2))?;
            Value::Null
        }
        "reconcileCommitRows" => {
            b.reconcile_commit_rows(num(1), arg(2))?;
            Value::Null
        }
        "applyStreamEvent" => json!(b.apply_stream_event(arg(1))?),
        "applyEvent" => json!(b.apply_event(arg(1))?),
        "applyHistoryPage" => json!(b.apply_history_page(arg(1))?),
        "flushCommits" => json!(b.flush_commits(num(1))?),
        "onTransportLost" => json!(b.on_transport_lost(arg(1))?),
        "onConnected" => json!(b.on_connected()?),
        "snapshotJson" => json!(b.snapshot_json()),
        "freshness" => json!(b.freshness()),
        "pendingUnknownCount" => json!(b.pending_unknown_count()),
        "historyStateJson" => json!(b.history_state_json()),
        "sanitizedDisplay" => json!(b.sanitized_display()),
        "sendReceipt" => json!(b.send_receipt(arg(1), arg(2), arg(3), arg(4), arg(5))?),
        "admitCommand" => json!(b.admit_command(arg(1))?),
        "settleCommand" => json!(b.settle_command(arg(1))?),
        _ => return Err(format!("Unknown bridge operation {}", arg(0))),
    })
}
fn main() {
    let home = std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
        .canonicalize()
        .unwrap();
    assert!(
        home.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("gnsh-")
    );
    for key in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_CORE_HOME",
        "AREAL_GUI_USER_DATA",
    ] {
        let dir = std::path::PathBuf::from(std::env::var_os(key).unwrap());
        assert!(dir.canonicalize().unwrap().starts_with(&home));
    }
    let mut sessions = std::collections::HashMap::<u64, SessionBridge>::new();
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .open(home.join("results"))
        .unwrap();
    for line in std::io::stdin().lock().lines() {
        let (id, request): (u64, Value) = serde_json::from_str(&line.unwrap()).unwrap();
        let result = invoke(sessions.entry(id).or_default(), &request);
        writeln!(output, "{}", json!(result)).unwrap();
    }
}
