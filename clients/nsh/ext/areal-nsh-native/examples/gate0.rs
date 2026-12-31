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
fn invoke(v: &Value) -> Result<Value, String> {
    let arg = |n: usize| v[n].as_str().expect("argument").to_string();
    Ok(match v[0].as_str().unwrap() {
        "connectHost" => json!(wait(SessionBridge::connect_host())?),
        "confirmNativeParent" => json!(SessionBridge::confirm_native_parent(arg(1), arg(2))),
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
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .open(home.join("results"))
        .unwrap();
    for line in std::io::stdin().lock().lines() {
        let (_, request): (u64, Value) = serde_json::from_str(&line.unwrap()).unwrap();
        let result = invoke(&request);
        writeln!(output, "{}", json!(result)).unwrap();
    }
}
