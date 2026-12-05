//! 连接结束只描述本端观察；它不是 Turn 的停止请求，也不证明谁先退出。
use super::{MAX_RESPONSE_BYTES, Outbound, RpcError, encode_outbound, json, response};
use axum::extract::ws::{CloseFrame, Message};
use futures_util::{Sink, SinkExt};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::{Error, error::ProtocolError};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WireError {
    Eof,
    Io(std::io::ErrorKind),
    Capacity,
    Protocol,
    Other,
}

impl WireError {
    pub fn from_axum(e: axum::Error) -> Self {
        let inner = e.into_inner();
        match inner.downcast_ref::<Error>() {
            Some(
                Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)
                | Error::ConnectionClosed
                | Error::AlreadyClosed,
            ) => Self::Eof,
            Some(Error::Io(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => Self::Eof,
            Some(Error::Io(e)) => Self::Io(e.kind()),
            Some(Error::Capacity(_) | Error::WriteBufferFull(_)) => Self::Capacity,
            Some(Error::Protocol(_) | Error::Utf8(_)) => Self::Protocol,
            _ => Self::Other,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Disconnect {
    PeerClose(Option<u16>),
    StreamEnded,
    Read(WireError),
    Write(WireError),
    WriteTimeout,
    ResponseTooLarge,
    QueueFull { capacity: usize },
    WriterGone,
    SubscriptionLagged { skipped: u64 },
    SubscriptionClosed,
}

impl Disconnect {
    fn close_frame(self) -> Option<CloseFrame> {
        let (code, reason) = match self {
            Self::ResponseTooLarge => (1009, "RESPONSE_TOO_LARGE"),
            Self::QueueFull { .. } => (1013, "CORE_SEND_QUEUE_FULL"),
            Self::SubscriptionLagged { .. } => (1013, "SUBSCRIPTION_LAGGED"),
            Self::SubscriptionClosed => (1011, "SUBSCRIPTION_CLOSED"),
            _ => return None,
        };
        Some(CloseFrame {
            code,
            reason: reason.into(),
        })
    }
}

impl From<broadcast::error::RecvError> for Disconnect {
    fn from(e: broadcast::error::RecvError) -> Self {
        match e {
            broadcast::error::RecvError::Lagged(skipped) => Self::SubscriptionLagged { skipped },
            broadcast::error::RecvError::Closed => Self::SubscriptionClosed,
        }
    }
}

#[derive(Clone)]
pub(super) struct ConnectionStop {
    pub token: CancellationToken,
    id: u64,
    first: Arc<OnceLock<Disconnect>>,
}

impl ConnectionStop {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::with_parent(CancellationToken::new())
    }

    pub fn with_parent(parent: CancellationToken) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self {
            token: parent.child_token(),
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            first: Arc::default(),
        }
    }

    pub fn end(&self, reason: Disconnect) {
        if self.first.set(reason).is_ok() {
            if matches!(reason, Disconnect::PeerClose(None | Some(1000 | 1001))) {
                tracing::debug!(connection_id = self.id, ?reason, "Core WebSocket closed");
            } else {
                tracing::warn!(connection_id = self.id, ?reason, "Core WebSocket ended");
            }
        }
        self.token.cancel();
    }

    pub fn close_frame(&self) -> Option<CloseFrame> {
        self.first.get().and_then(|reason| reason.close_frame())
    }

    // 诊断不经过已经满或已关闭的队列，不会被清理过程中派生的错误覆盖。
    pub fn enqueue<T>(&self, tx: &mpsc::Sender<T>, value: T) -> bool {
        match tx.try_send(value) {
            Ok(()) => true,
            Err(e) => {
                self.end(match e {
                    mpsc::error::TrySendError::Full(_) => Disconnect::QueueFull {
                        capacity: tx.max_capacity(),
                    },
                    mpsc::error::TrySendError::Closed(_) => Disconnect::WriterGone,
                });
                false
            }
        }
    }
}

pub(super) async fn write_connection(
    mut sink: impl Sink<Message, Error = axum::Error> + Unpin,
    mut rx: mpsc::Receiver<Outbound>,
    writer_stop: ConnectionStop,
) {
    loop {
        let outbound = tokio::select! { biased; _ = writer_stop.token.cancelled() => break, value = rx.recv() => value };
        let Some(outbound) = outbound else {
            writer_stop.end(Disconnect::WriterGone);
            break;
        };
        let (value, observation) = match outbound {
            Outbound::Message(value) => (value, None),
            Outbound::Observation {
                value,
                subscription,
            } => (value, Some(subscription)),
            Outbound::Event {
                value,
                subscription,
            } => {
                if subscription.is_cancelled() {
                    continue;
                }
                (value, None)
            }
        };
        let text = encode_outbound(&value).or_else(|| {
            if let Some(subscription) = observation {
                subscription.cancel();
            }
            let id = value.get("id").filter(|_| value.get("method").is_none())?;
            encode_outbound(&response(
                id.clone(),
                Err(RpcError {
                    code: -32001,
                    message: "Core response exceeds the supported loading size".into(),
                    data: Some(json!({
                        "reason": "RESPONSE_TOO_LARGE",
                        "limitBytes": MAX_RESPONSE_BYTES,
                        "retryable": false,
                        "delivery": "resultUnavailable",
                    })),
                }),
            ))
        });
        let Some(text) = text else {
            writer_stop.end(Disconnect::ResponseTooLarge);
            break;
        };
        match tokio::time::timeout(
            Duration::from_secs(5),
            sink.send(Message::Text(text.into())),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                writer_stop.end(Disconnect::Write(WireError::from_axum(e)));
                break;
            }
            Err(_) => {
                writer_stop.end(Disconnect::WriteTimeout);
                break;
            }
        }
    }
    // 对端可能已断开；告知原因只尽力一次，不阻塞连接清理。
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        if let Some(frame) = writer_stop.close_frame() {
            let _ = sink.send(Message::Close(Some(frame))).await;
        }
        sink.close().await
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_queue_keeps_its_close_frame_after_receiver_drops() {
        let stop = ConnectionStop::new();
        let (tx, rx) = mpsc::channel(1);
        assert!(stop.enqueue(&tx, 1));
        assert!(!stop.enqueue(&tx, 2));
        drop(rx);
        assert!(!stop.enqueue(&tx, 3));
        assert_eq!(
            stop.first.get(),
            Some(&Disconnect::QueueFull { capacity: 1 })
        );
        let frame = stop.close_frame().unwrap();
        assert_eq!(
            (frame.code, frame.reason.as_str()),
            (1013, "CORE_SEND_QUEUE_FULL")
        );
        let closed = ConnectionStop::new();
        assert!(!closed.enqueue(&tx, 4));
        assert_eq!(closed.first.get(), Some(&Disconnect::WriterGone));
        assert!(closed.close_frame().is_none());
    }
    #[tokio::test]
    async fn writer_reports_overflow_on_the_wire_even_when_the_queue_cannot_take_a_close() {
        use axum::{Router, extract::WebSocketUpgrade, routing::get};
        use futures_util::StreamExt;
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route(
            "/",
            get(|ws: WebSocketUpgrade| async {
                ws.on_upgrade(|socket| async move {
                    let (sink, _reader) = socket.split();
                    let stop = ConnectionStop::new();
                    let (tx, rx) = mpsc::channel(1);
                    assert!(stop.enqueue(&tx, Outbound::Message(json!(1))));
                    assert!(!stop.enqueue(&tx, Outbound::Message(json!(2))));
                    write_connection(sink, rx, stop).await;
                })
            }),
        );
        let shutdown = CancellationToken::new();
        let signal = shutdown.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(signal.cancelled_owned())
                .await
                .unwrap()
        });
        let (mut client, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let msg = tokio::time::timeout(Duration::from_secs(2), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let tokio_tungstenite::tungstenite::Message::Close(Some(frame)) = msg else {
            panic!("typed close expected")
        };
        assert_eq!(
            (u16::from(frame.code), frame.reason.as_str()),
            (1013, "CORE_SEND_QUEUE_FULL")
        );
        drop(client);
        shutdown.cancel();
        server.await.unwrap();
    }
}
