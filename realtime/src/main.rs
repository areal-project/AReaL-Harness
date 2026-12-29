//! 每个进程只承载一次会话。控制面仅走父进程继承的管道，不创建监听端口。

mod live_session;
mod session;
mod turn_transport;
mod wire;

use serde_json::json;
use std::{
    io::{self, BufRead, Read},
    time::Duration,
};
use tokio::{runtime::Builder, sync::mpsc, time::timeout};

type Result<T> = std::result::Result<T, &'static str>;
type Receiver = mpsc::Receiver<Result<Vec<u8>>>;

const MAX_LINE: usize = 1 << 21;

fn read_frame(input: &mut impl BufRead) -> Result<Option<Vec<u8>>> {
    let mut line = vec![];
    let n = input
        .take((MAX_LINE + 1) as u64)
        .read_until(b'\n', &mut line)
        .map_err(|_| "INPUT_FAILED")?;
    match n {
        0 => Ok(None),
        1..=MAX_LINE if line.last() == Some(&b'\n') => Ok(Some(line)),
        _ => Err("INVALID_FRAME"),
    }
}

fn commands() -> Receiver {
    let (sender, receiver) = mpsc::channel(4);
    // 可中断的网络任务不等待阻塞式 stdin 在线程池中退出。
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            match read_frame(&mut input) {
                Ok(Some(line)) => {
                    if sender.blocking_send(Ok(line)).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(code) => {
                    let _ = sender.blocking_send(Err(code));
                    break;
                }
            }
        }
    });
    receiver
}

async fn run(local: bool) -> Result<()> {
    let mut rx = commands();
    let first = timeout(Duration::from_secs(5), rx.recv())
        .await
        .map_err(|_| "START_TIMEOUT")?
        .ok_or("MISSING_START")??;
    let start: wire::Start = serde_json::from_slice(&first).map_err(|_| "BAD_START")?;
    drop(first);
    session::serve(start, local, &mut rx).await
}

fn main() -> std::process::ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--version" {
        println!(
            "{}",
            json!({"name":"areal-realtime","version":env!("CARGO_PKG_VERSION"),"ipc":1,
            "modes":["turn","live"],"managed_turn":true,
            "live_profiles":[areal_realtime::live::PROFILE,live_session::PROFILE]})
        );
        return std::process::ExitCode::SUCCESS;
    }
    let local = args.len() == 1 && args[0] == "--loopback-test";
    if !local && !args.is_empty() {
        return std::process::ExitCode::FAILURE;
    }
    let rt = Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let status = rt.block_on(async {
        match run(local).await {
            Ok(()) => match wire::emit(&json!({"type":"closed"})).await {
                Ok(()) => std::process::ExitCode::SUCCESS,
                Err(_) => std::process::ExitCode::FAILURE,
            },
            Err(code) => {
                // 原始错误可能包含鉴权信息、地址或音频，管道仅传固定错误码。
                let _ = wire::emit(&json!({"type":"error","code":code})).await;
                std::process::ExitCode::FAILURE
            }
        }
    });
    rt.shutdown_timeout(Duration::from_millis(100));
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn input_needs_a_bounded_complete_frame() {
        assert!(read_frame(&mut &b"{}"[..]).is_err());
        assert!(read_frame(&mut &vec![0; MAX_LINE + 1][..]).is_err());
        assert_eq!(
            read_frame(&mut &b"{}\n{}\n"[..]),
            Ok(Some(b"{}\n".to_vec()))
        );
    }
}
