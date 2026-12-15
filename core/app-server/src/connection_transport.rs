//! 连接结束只描述本端观察；它不是 Turn 的停止请求，也不证明谁先退出。
use super::{MAX_RESPONSE_BYTES, Outbound, RpcError, Value, encode_outbound, json, response};
use axum::extract::ws::{CloseFrame, Message};
use futures_util::{Sink, SinkExt};
use std::collections::VecDeque;
use std::sync::{
    Arc, Mutex as StdMutex, OnceLock,
    atomic::{AtomicU64, AtomicUsize, Ordering},
};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, mpsc};
use tokio_tungstenite::tungstenite::{Error, error::ProtocolError};
use tokio_util::sync::CancellationToken;

const MAX_COALESCED_DELTA_BYTES: usize = 256 * 1024;

fn non_empty_str<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub(super) fn try_coalesce_delta_event(tail: &mut Value, incoming: &Value) -> bool {
    let Some(method) = tail.get("method").and_then(Value::as_str) else {
        return false;
    };
    if incoming.get("method").and_then(Value::as_str) != Some(method) {
        return false;
    }
    let (Some(tail_params), Some(in_params)) = (tail.get("params"), incoming.get("params")) else {
        return false;
    };
    let same_item = match (
        non_empty_str(tail_params, "threadId"),
        non_empty_str(tail_params, "turnId"),
        non_empty_str(tail_params, "itemId"),
    ) {
        (Some(t1), Some(u1), Some(i1)) => {
            non_empty_str(in_params, "threadId") == Some(t1)
                && non_empty_str(in_params, "turnId") == Some(u1)
                && non_empty_str(in_params, "itemId") == Some(i1)
        }
        _ => false,
    };
    if !same_item {
        return false;
    }
    let index_matches = match method {
        "item/agentMessage/delta" => true,
        "item/reasoning/textDelta" => match tail_params.get("contentIndex").and_then(Value::as_u64)
        {
            Some(idx) => in_params.get("contentIndex").and_then(Value::as_u64) == Some(idx),
            None => false,
        },
        "item/reasoning/summaryTextDelta" => {
            match tail_params.get("summaryIndex").and_then(Value::as_u64) {
                Some(idx) => in_params.get("summaryIndex").and_then(Value::as_u64) == Some(idx),
                None => false,
            }
        }
        _ => return false,
    };
    if !index_matches {
        return false;
    }
    let Some(incoming_delta) = in_params.get("delta").and_then(Value::as_str) else {
        return false;
    };
    let Some(tail_len) = tail_params
        .get("delta")
        .and_then(Value::as_str)
        .map(str::len)
    else {
        return false;
    };
    if tail_len.saturating_add(incoming_delta.len()) > MAX_COALESCED_DELTA_BYTES {
        return false;
    }
    if let Some(Value::String(existing)) = tail
        .get_mut("params")
        .and_then(Value::as_object_mut)
        .and_then(|map| map.get_mut("delta"))
    {
        existing.push_str(incoming_delta);
        return true;
    }
    false
}

struct OutboundQueueState {
    queue: VecDeque<Outbound>,
    receiver_alive: bool,
}

struct OutboundInner {
    capacity: usize,
    senders: AtomicUsize,
    state: StdMutex<OutboundQueueState>,
    notify: Notify,
}

pub(super) struct OutboundSender {
    inner: Arc<OutboundInner>,
}

impl Clone for OutboundSender {
    fn clone(&self) -> Self {
        self.inner.senders.fetch_add(1, Ordering::Relaxed);
        Self {
            inner: self.inner.clone(),
        }
    }
}

impl Drop for OutboundSender {
    fn drop(&mut self) {
        if self.inner.senders.fetch_sub(1, Ordering::AcqRel) == 1 {
            let _guard = self.inner.state.lock().unwrap();
            self.inner.notify.notify_waiters();
        }
    }
}

impl OutboundSender {
    pub fn max_capacity(&self) -> usize {
        self.inner.capacity
    }

    pub fn try_send(&self, value: Outbound) -> Result<(), mpsc::error::TrySendError<Outbound>> {
        let mut state = self.inner.state.lock().unwrap();
        if !state.receiver_alive {
            return Err(mpsc::error::TrySendError::Closed(value));
        }
        // 写端尚未取走时，同一订阅代际与同一条目的连续流式增量在队尾原地合并，避免高频单 token 撑爆出站槽位。
        if let Outbound::Event {
            value: incoming_val,
            subscription: incoming_sub,
            delivery_id: incoming_id,
        } = &value
            && !incoming_sub.is_cancelled()
            && let Some(Outbound::Event {
                value: tail_val,
                subscription: tail_sub,
                delivery_id: tail_id,
            }) = state.queue.back_mut()
            && *tail_id == *incoming_id
            && !tail_sub.is_cancelled()
            && try_coalesce_delta_event(tail_val, incoming_val)
        {
            return Ok(());
        }
        if state.queue.len() >= self.inner.capacity {
            return Err(mpsc::error::TrySendError::Full(value));
        }
        state.queue.push_back(value);
        drop(state);
        self.inner.notify.notify_one();
        Ok(())
    }
}

pub(super) struct OutboundReceiver {
    inner: Arc<OutboundInner>,
}

impl Drop for OutboundReceiver {
    fn drop(&mut self) {
        let mut state = self.inner.state.lock().unwrap();
        state.receiver_alive = false;
        state.queue.clear();
    }
}

impl OutboundReceiver {
    pub async fn recv(&mut self) -> Option<Outbound> {
        loop {
            let notified = self.inner.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.inner.state.lock().unwrap();
                if let Some(item) = state.queue.pop_front() {
                    return Some(item);
                }
                if self.inner.senders.load(Ordering::Acquire) == 0 {
                    return None;
                }
            }
            notified.await;
        }
    }

    #[cfg(test)]
    pub fn try_recv(&mut self) -> Result<Outbound, mpsc::error::TryRecvError> {
        let mut state = self.inner.state.lock().unwrap();
        if let Some(item) = state.queue.pop_front() {
            return Ok(item);
        }
        if self.inner.senders.load(Ordering::Acquire) == 0 {
            Err(mpsc::error::TryRecvError::Disconnected)
        } else {
            Err(mpsc::error::TryRecvError::Empty)
        }
    }
}

pub(super) fn outbound_channel(capacity: usize) -> (OutboundSender, OutboundReceiver) {
    assert!(capacity > 0, "outbound channel capacity must be > 0");
    let inner = Arc::new(OutboundInner {
        capacity,
        senders: AtomicUsize::new(1),
        state: StdMutex::new(OutboundQueueState {
            queue: VecDeque::with_capacity(capacity.min(64)),
            receiver_alive: true,
        }),
        notify: Notify::new(),
    });
    (
        OutboundSender {
            inner: inner.clone(),
        },
        OutboundReceiver { inner },
    )
}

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
    pub fn enqueue(&self, tx: &OutboundSender, value: Outbound) -> bool {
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
    mut rx: OutboundReceiver,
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
                ..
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
        let (tx, rx) = outbound_channel(1);
        assert!(stop.enqueue(&tx, Outbound::Message(json!(1))));
        assert!(!stop.enqueue(&tx, Outbound::Message(json!(2))));
        drop(rx);
        assert!(!stop.enqueue(&tx, Outbound::Message(json!(3))));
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
        assert!(!closed.enqueue(&tx, Outbound::Message(json!(4))));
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
                    let (tx, rx) = outbound_channel(1);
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

    #[tokio::test]
    async fn outbound_channel_coalesces_same_item_deltas_without_crossing_events_or_generations() {
        let stop = ConnectionStop::new();
        let (tx, mut rx) = outbound_channel(2);
        let sub = CancellationToken::new();
        let mut expected = String::new();
        for idx in 0..1000 {
            let chunk = format!("t{idx} ");
            expected.push_str(&chunk);
            assert!(stop.enqueue(
                &tx,
                Outbound::Event {
                    value: json!({
                        "method": "item/reasoning/textDelta",
                        "params": {
                            "threadId": "th-1",
                            "turnId": "tu-1",
                            "itemId": "it-1",
                            "contentIndex": 0,
                            "delta": chunk,
                        }
                    }),
                    subscription: sub.clone(),
                    delivery_id: 7,
                }
            ));
        }
        // 不同订阅代际或非增量事件不可与前序增量合并，必须排在合并后的增量之后。
        assert!(stop.enqueue(
            &tx,
            Outbound::Event {
                value: json!({
                    "method": "item/reasoning/textDelta",
                    "params": {
                        "threadId": "th-1",
                        "turnId": "tu-1",
                        "itemId": "it-1",
                        "contentIndex": 0,
                        "delta": "next-gen",
                    }
                }),
                subscription: sub.clone(),
                delivery_id: 8,
            }
        ));
        assert!(stop.first.get().is_none());
        let first = rx.recv().await.unwrap();
        let second = rx.recv().await.unwrap();
        let Outbound::Event { value: v1, .. } = first else {
            panic!("expected first coalesced event");
        };
        let Outbound::Event { value: v2, .. } = second else {
            panic!("expected second generation event");
        };
        assert_eq!(v1["params"]["delta"], expected);
        assert_eq!(v2["params"]["delta"], "next-gen");
    }
}
