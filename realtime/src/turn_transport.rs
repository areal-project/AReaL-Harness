//! 每个话权进程仅拥有一个连接。受管模式的回执期限和恢复完全由采集端持有。
use crate::{
    Receiver, Result,
    session::parse,
    wire::{self, Command, Managed, Socket, Start},
};
use areal_realtime::turn::TurnProtocol;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{collections::VecDeque, io::ErrorKind, time::Duration};
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::{
    Error, Message,
    error::ProtocolError,
    protocol::{CloseFrame, frame::coding::CloseCode},
};

struct Heartbeat {
    interval: Duration,
    limit: Duration,
    due: Instant,
    pending: Option<[u8; 8]>,
    serial: u64,
}

impl Heartbeat {
    fn new(options: &Managed) -> Result<Self> {
        if !(1000..=60000).contains(&options.ping_interval_ms)
            || !(500..=60000).contains(&options.ping_timeout_ms)
        {
            return Err("BAD_PING_SETTINGS");
        }
        let interval = Duration::from_millis(options.ping_interval_ms);
        Ok(Self {
            interval,
            limit: Duration::from_millis(options.ping_timeout_ms),
            due: Instant::now() + interval,
            pending: None,
            serial: 0,
        })
    }

    fn ping(&mut self) -> Result<Message> {
        if self.pending.is_some() {
            return Err("PING_TIMEOUT");
        }
        self.serial += 1;
        let bytes = self.serial.to_be_bytes();
        self.pending = Some(bytes);
        self.due = Instant::now() + self.limit;
        Ok(Message::Ping(bytes.to_vec().into()))
    }

    fn pong(&mut self, payload: &[u8]) {
        if self.pending.is_some_and(|expected| payload == expected) {
            self.pending = None;
            self.due = self.due - self.limit + self.interval;
        }
    }
}

fn transport_error(error: Error) -> &'static str {
    match error {
        Error::Io(err)
            if matches!(
                err.kind(),
                ErrorKind::ConnectionReset
                    | ErrorKind::BrokenPipe
                    | ErrorKind::UnexpectedEof
                    | ErrorKind::ConnectionAborted
            ) =>
        {
            "TRANSPORT_RESET"
        }
        Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => "TRANSPORT_RESET",
        Error::ConnectionClosed => "REMOTE_CLOSED",
        _ => "TRANSPORT_FAILED",
    }
}

fn rejection(event: &Value) -> Result<()> {
    match event["type"].as_str() {
        Some("error")
            if matches!(
                event["error"]["code"].as_str(),
                Some("unauthorized" | "forbidden")
            ) =>
        {
            Err("AUTH_REJECTED")
        }
        Some(kind) if kind == "error" || kind.ends_with(".failed") => Err("REALTIME_REJECTED"),
        _ => Ok(()),
    }
}

enum Action {
    Command(Command),
    Event(Value),
}

struct Link {
    socket: Socket,
    heartbeat: Option<Heartbeat>,
}

impl Link {
    async fn send(&mut self, message: Message) -> Result<()> {
        if self.heartbeat.is_none() {
            return wire::send(&mut self.socket, message).await;
        }
        if message.len() > wire::MAX_WS {
            return Err("FRAME_TOO_LARGE");
        }
        self.socket.send(message).await.map_err(transport_error)
    }

    async fn transmit(&mut self, event: Value) -> Result<()> {
        self.send(Message::Text(event.to_string().into())).await
    }

    async fn next(
        &mut self,
        rx: &mut Receiver,
        accepting: bool,
        deadline: Option<Instant>,
    ) -> Result<Action> {
        loop {
            let tick = self.heartbeat.as_ref().map(|hb| hb.due);
            let incoming = tokio::select! {
                biased;
                _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    return Err("RECEIPT_TIMEOUT");
                }
                _ = sleep_until(tick.unwrap_or_else(Instant::now)), if tick.is_some() => {
                    let ping = self.heartbeat.as_mut().ok_or("BAD_PING_SETTINGS")?.ping()?;
                    self.send(ping).await?;
                    continue;
                }
                // 受管模式由父进程按窗口授信。满窗仍读取控制指令和父进程退出信号。
                command = rx.recv(), if accepting || self.heartbeat.is_some() => {
                    return Ok(Action::Command(parse(command)?));
                }
                incoming = self.socket.next() => incoming.ok_or("REMOTE_CLOSED")?.map_err(transport_error)?,
            };
            match incoming {
                Message::Text(text) => {
                    return Ok(Action::Event(wire::unique::parse(text.as_bytes())?));
                }
                Message::Binary(bytes) if self.heartbeat.is_some() => {
                    return Ok(Action::Event(wire::unique::parse(&bytes)?));
                }
                Message::Pong(payload) => {
                    if let Some(hb) = &mut self.heartbeat {
                        hb.pong(&payload);
                    }
                }
                Message::Ping(_) => continue,
                Message::Close(frame) => {
                    // 空关闭帧表示对端发送了 1005，和网络断开时没有收到帧不同。
                    let retryable = match frame {
                        Some(frame) => matches!(u16::from(frame.code), 1000 | 1001 | 1012),
                        None => self.heartbeat.is_none(),
                    };
                    let _ = self.socket.flush().await;
                    return Err(if retryable {
                        "REMOTE_CLOSED"
                    } else {
                        "REMOTE_REJECTED"
                    });
                }
                _ => return Err("BAD_MESSAGE"),
            }
        }
    }

    async fn negotiate(&mut self, rx: &mut Receiver, codec: &mut TurnProtocol) -> Result<()> {
        let Action::Event(created) = self.next(rx, false, None).await? else {
            return Err("BAD_COMMAND");
        };
        rejection(&created)?;
        self.transmit(codec.created(&created)?).await?;
        let Action::Event(ack) = self.next(rx, false, None).await? else {
            return Err("BAD_COMMAND");
        };
        if let Err(code) = codec.updated(&ack) {
            if code != "TURN_CAPACITY_BUSY" {
                rejection(&ack)?;
            }
            return Err(code);
        }
        Ok(())
    }
}

pub async fn serve(start: Start, local: bool, rx: &mut Receiver) -> Result<()> {
    let window = start.max_inflight.unwrap_or(4);
    let mut codec = TurnProtocol::new(start.settings.clone(), start.onset_profile.clone(), window)?;
    let mut link = if let Some(options) = &start.managed {
        if start.receipt_timeout_ms.is_some() {
            return Err("CONFLICTING_TIMEOUTS");
        }
        let mut heartbeat = Heartbeat::new(options)?;
        let socket = tokio::select! {
            biased;
            input = rx.recv() => {
                parse(input)?;
                return Err("BAD_COMMAND");
            }
            result = wire::open(&start, local) => result?,
        };
        heartbeat.due = Instant::now() + heartbeat.interval;
        wire::emit(&json!({"type":"connected","version":1,"mode":"turn"})).await?;
        let mut link = Link {
            socket,
            heartbeat: Some(heartbeat),
        };
        link.negotiate(rx, &mut codec).await?;
        link
    } else {
        let socket = timeout(Duration::from_secs(5), wire::open(&start, local))
            .await
            .map_err(|_| "CONNECT_TIMEOUT")??;
        let mut link = Link {
            socket,
            heartbeat: None,
        };
        timeout(Duration::from_secs(5), link.negotiate(rx, &mut codec))
            .await
            .map_err(|_| "HANDSHAKE_TIMEOUT")??;
        link
    };
    let (backend, stream) = codec.epochs();
    wire::emit(&json!({"type":"ready","version":1,"mode":"turn",
        "backend_epoch":backend,"stream_epoch":stream,"settings":codec.effective_settings()}))
    .await?;
    let mut deadlines = VecDeque::new();
    let limit = Duration::from_millis(start.receipt_timeout_ms.unwrap_or(1280));
    loop {
        match link
            .next(rx, codec.inflight() < window, deadlines.front().copied())
            .await?
        {
            Action::Command(Command::Append {
                seq,
                audio,
                playing: Some(playing),
            }) => {
                let request = codec.append(seq, &wire::decode(&audio)?, playing)?;
                if start.managed.is_none() {
                    deadlines.push_back(Instant::now() + limit);
                }
                link.transmit(request).await?;
            }
            Action::Command(Command::Close) => {
                if codec.inflight() != 0 {
                    return Err("TURN_INCOMPLETE");
                }
                link.send(Message::Close(Some(CloseFrame {
                    code: CloseCode::Normal,
                    reason: "".into(),
                })))
                .await?;
                return Ok(());
            }
            Action::Command(_) => return Err("BAD_COMMAND"),
            Action::Event(event) => {
                rejection(&event)?;
                if let Some(frame) = codec.receipt(event)? {
                    if start.managed.is_none() {
                        deadlines.pop_front().ok_or("UNSOLICITED_RECEIPT")?;
                    }
                    wire::emit(&frame).await?;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_pong_can_extend_liveness() {
        let mut hb = Heartbeat::new(&Managed {
            ping_interval_ms: 15000,
            ping_timeout_ms: 8000,
        })
        .unwrap();
        let ping = hb.ping().unwrap();
        let due = hb.due;
        hb.pong(b"other");
        assert_eq!(hb.due, due);
        assert_eq!(hb.ping(), Err("PING_TIMEOUT"));
        hb.pong(&ping.into_data());
        assert_eq!(hb.due, due + Duration::from_secs(7));
        assert!(hb.ping().is_ok());
    }

    #[tokio::test]
    async fn invalid_timeout_ownership_and_heartbeat_are_rejected_before_dial() {
        for (interval, limit, receipt, code) in [
            (1000, 500, Some(1280), "CONFLICTING_TIMEOUTS"),
            (999, 500, None, "BAD_PING_SETTINGS"),
            (60001, 500, None, "BAD_PING_SETTINGS"),
            (1000, 499, None, "BAD_PING_SETTINGS"),
            (1000, 60001, None, "BAD_PING_SETTINGS"),
        ] {
            let (_, mut rx) = tokio::sync::mpsc::channel(1);
            let start=serde_json::from_value(json!({
                "type":"start", "version":1, "mode":"turn", "url":"invalid", "receipt_timeout_ms":receipt,
                "managed":{"ping_interval_ms":interval,"ping_timeout_ms":limit}
            })).unwrap();
            assert_eq!(serve(start, true, &mut rx).await, Err(code));
        }
    }
}
