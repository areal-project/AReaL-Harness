use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{Mutex, Notify, mpsc, oneshot},
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Error as WsError, Message, client::IntoClientRequest},
};

const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_COALESCED_DELTA_BYTES: usize = 256 * 1024;

fn non_empty_str<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn try_coalesce_delta_event(tail: &mut Value, incoming: &Value) -> bool {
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

struct EventInner {
    capacity: usize,
    sender_alive: AtomicBool,
    state: StdMutex<(VecDeque<Value>, bool)>,
    item_ready: Notify,
    space_ready: Notify,
}

struct EventSender {
    inner: Arc<EventInner>,
}

impl Drop for EventSender {
    fn drop(&mut self) {
        self.inner.sender_alive.store(false, Ordering::Release);
        let _guard = self.inner.state.lock().unwrap();
        self.inner.item_ready.notify_waiters();
    }
}

impl EventSender {
    fn try_send(&self, value: Value) -> Result<(), mpsc::error::TrySendError<Value>> {
        let mut state = self.inner.state.lock().unwrap();
        if !state.1 {
            return Err(mpsc::error::TrySendError::Closed(value));
        }
        if let Some(tail) = state.0.back_mut()
            && try_coalesce_delta_event(tail, &value)
        {
            return Ok(());
        }
        if state.0.len() >= self.inner.capacity {
            return Err(mpsc::error::TrySendError::Full(value));
        }
        state.0.push_back(value);
        drop(state);
        self.inner.item_ready.notify_one();
        Ok(())
    }

    async fn send(&self, mut value: Value) -> Result<(), Value> {
        loop {
            let notified = self.inner.space_ready.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match self.try_send(value) {
                Ok(()) => return Ok(()),
                Err(mpsc::error::TrySendError::Closed(v)) => return Err(v),
                Err(mpsc::error::TrySendError::Full(v)) => value = v,
            }
            notified.await;
        }
    }
}

pub struct EventReceiver {
    inner: Arc<EventInner>,
}

impl Drop for EventReceiver {
    fn drop(&mut self) {
        let mut state = self.inner.state.lock().unwrap();
        state.1 = false;
        state.0.clear();
        drop(state);
        self.inner.space_ready.notify_waiters();
    }
}

impl EventReceiver {
    pub async fn recv(&mut self) -> Option<Value> {
        loop {
            let notified = self.inner.item_ready.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.inner.state.lock().unwrap();
                if let Some(item) = state.0.pop_front() {
                    drop(state);
                    self.inner.space_ready.notify_one();
                    return Some(item);
                }
                if !self.inner.sender_alive.load(Ordering::Acquire) {
                    return None;
                }
            }
            notified.await;
        }
    }
}

fn event_channel(capacity: usize) -> (EventSender, EventReceiver) {
    let inner = Arc::new(EventInner {
        capacity,
        sender_alive: AtomicBool::new(true),
        state: StdMutex::new((VecDeque::with_capacity(capacity.min(64)), true)),
        item_ready: Notify::new(),
        space_ready: Notify::new(),
    });
    (
        EventSender {
            inner: inner.clone(),
        },
        EventReceiver { inner },
    )
}

#[derive(Default)]
struct Pending {
    calls: HashMap<u64, oneshot::Sender<Value>>,
    end: Option<&'static str>,
}

#[derive(Clone)]
pub struct RpcClient {
    out: mpsc::Sender<Value>,
    pending: Arc<Mutex<Pending>>,
    sequence: Arc<AtomicU64>,
}

impl RpcClient {
    pub async fn disconnect_reason(&self) -> &'static str {
        self.pending
            .lock()
            .await
            .end
            .unwrap_or("transport worker ended")
    }

    pub async fn send(&self, value: Value) -> Result<()> {
        if self.out.send(value).await.is_err() {
            bail!(
                "Core RPC {}: request was not queued",
                self.disconnect_reason().await
            );
        }
        Ok(())
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.pending.lock().await;
            if let Some(reason) = state.end {
                bail!("Core RPC {reason}: request was not queued");
            }
            state.calls.insert(id, tx);
        }
        if let Err(error) = self
            .send(json!({"id":id,"method":method,"params":params}))
            .await
        {
            self.pending.lock().await.calls.remove(&id);
            return Err(error);
        }
        let result = tokio::time::timeout(Duration::from_secs(65), rx).await;
        self.pending.lock().await.calls.remove(&id);
        let v =
            match result.context("Core response deadline; query request receipt before retry")? {
                Ok(v) => v,
                Err(_) => bail!(
                    "Core RPC {}; acceptance is UNKNOWN; query the original receipt before retry",
                    self.disconnect_reason().await
                ),
            };
        if let Some(error) = v.get("error") {
            bail!("Core: {error}");
        }
        Ok(v["result"].clone())
    }
}

pub struct Rpc {
    client: RpcClient,
    pub events: EventReceiver,
}

impl Rpc {
    pub async fn connect(endpoint: &str, token: &str) -> Result<Self> {
        let mut request = endpoint.into_client_request()?;
        request
            .headers_mut()
            .insert("Authorization", format!("Bearer {token}").parse()?);
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
            .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(180),
            tokio_tungstenite::connect_async_with_config(request, Some(config), false),
        )
        .await??;
        Ok(Self::from_socket(socket))
    }

    pub fn split(self) -> (RpcClient, EventReceiver) {
        (self.client, self.events)
    }

    fn from_socket<S: AsyncRead + AsyncWrite + Send + Unpin + 'static>(
        socket: WebSocketStream<S>,
    ) -> Self {
        let (mut writer, mut reader) = socket.split();
        let (out, mut messages) = mpsc::channel::<Value>(32);
        let (events_tx, events) = event_channel(512);
        let pending = Arc::new(Mutex::new(Pending::default()));
        let p = pending.clone();
        tokio::spawn(async move {
            let write = async {
                while let Some(v) = messages.recv().await {
                    match tokio::time::timeout(
                        Duration::from_secs(10),
                        writer.send(Message::Text(v.to_string().into())),
                    )
                    .await
                    {
                        Ok(Ok(())) => {}
                        Ok(Err(_)) => return "write failed",
                        Err(_) => return "write timeout",
                    }
                }
                "request channel closed"
            };
            let mut last = None;
            let read = async {
                loop {
                    let frame = match reader.next().await {
                        Some(Ok(Message::Close(_))) => return "peer close frame",
                        Some(Ok(frame)) => frame,
                        Some(Err(WsError::Io(_))) => return "read I/O error",
                        Some(Err(_)) => return "WebSocket read error",
                        None => return "read EOF",
                    };
                    if let Message::Text(text) = frame {
                        let Ok(v) = serde_json::from_str::<Value>(&text) else {
                            return "invalid JSON on read";
                        };
                        if v.get("method").is_none() {
                            if let Some(id) = v["id"].as_u64()
                                && let Some(tx) = p.lock().await.calls.remove(&id)
                            {
                                let _ = tx.send(v);
                            }
                        } else {
                            match events_tx.try_send(v) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    return "event receiver closed";
                                }
                                Err(mpsc::error::TrySendError::Full(v)) => {
                                    last = Some(v);
                                    return "event queue full";
                                }
                            }
                        }
                    }
                }
            };
            // 并行读写；若两者同次就绪，先投递已到达的回复/终态，再通知未决调用。
            let cause = tokio::select! { biased; end = read => end, end = write => end };
            let mut state = p.lock().await;
            state.end = Some(cause);
            messages.close();
            state.calls.clear();
            drop(state);
            if matches!(cause, "request channel closed" | "event receiver closed") {
                let _ = tokio::time::timeout(CLOSE_TIMEOUT, writer.close()).await;
            }
            drop(writer);
            drop(reader);
            drop(messages);
            if let Some(v) = last {
                let _ = events_tx.send(v).await;
            }
        });
        Self {
            client: RpcClient {
                out,
                pending,
                sequence: Arc::new(AtomicU64::new(1)),
            },
            events,
        }
    }

    pub async fn disconnect_reason(&self) -> &'static str {
        self.client.disconnect_reason().await
    }

    pub async fn close(mut self) {
        drop(self.client);
        // 正常退出要让写入者发完 Close；保持事件接收端可用，不让排队的通知阻塞收尾。
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, async {
            while self.events.recv().await.is_some() {}
        })
        .await;
    }

    pub async fn send(&self, value: Value) -> Result<()> {
        self.client.send(value).await
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.client.call(method, params).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io,
        pin::Pin,
        task::{Context as TaskContext, Poll},
    };
    use tokio::io::{DuplexStream, ReadBuf};
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[tokio::test(start_paused = true)]
    async fn credential_rpc_preserves_structured_reason_for_acp() {
        use crate::acp::protocol::{ERR_AUTH_REQUIRED, classify_core_error};
        let (a, b) = tokio::io::duplex(4096);
        let rpc = Rpc::from_socket(WebSocketStream::from_raw_socket(a, Role::Client, None).await);
        let mut peer = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        for reason in ["CREDENTIAL_UNAVAILABLE", "MODEL_CREDENTIAL_UNAVAILABLE"] {
            let error =
                json!({"code":-32000,"message":"Provider unavailable","data":{"reason":reason}});
            let (result, ()) = tokio::join!(rpc.call("areal/thread/configure", json!({})), async {
                let req: Value =
                    serde_json::from_str(peer.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                peer.send(Message::Text(
                    json!({"id":req["id"],"error":error}).to_string().into(),
                ))
                .await
                .unwrap();
            });
            let text = result.unwrap_err().to_string();
            let (code, _, data) = classify_core_error(&text);
            assert_eq!(code, ERR_AUTH_REQUIRED);
            assert_eq!(data.unwrap()["detail"], format!("Core: {error}"));
            assert!(!text.contains("--model"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn normal_exit_flushes_prior_requests_then_sends_a_close_frame() {
        let (a, b) = tokio::io::duplex(4096);
        let a = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut peer = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let rpc = Rpc::from_socket(a);
        rpc.send(json!({"method":"initialized"})).await.unwrap();
        let before = tokio::time::Instant::now();
        let (_, ()) = tokio::join!(rpc.close(), async {
            let frame = peer.next().await.unwrap().unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap()["method"],
                "initialized"
            );
            assert!(matches!(peer.next().await, Some(Ok(Message::Close(None)))));
        });
        assert!(before.elapsed() < CLOSE_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn peer_close_settles_waiters_but_keeps_prior_reply_and_terminal_notification() {
        let (a, b) = tokio::io::duplex(4096);
        let a = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut b = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let mut rpc = Rpc::from_socket(a);
        let peer = tokio::spawn(async move {
            let mut first = None;
            for _ in 0..2 {
                let request: Value =
                    serde_json::from_str(b.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                if request["method"] == "first" {
                    first = request["id"].as_u64();
                }
            }
            let id = first.unwrap();
            for v in [
                json!({"id":id,"result":"accepted"}),
                json!({"method":"turn/completed","params":{"turnId":"mine"}}),
            ] {
                b.send(Message::Text(v.to_string().into())).await.unwrap();
            }
            b.send(Message::Close(None)).await.unwrap();
        });
        let before = tokio::time::Instant::now();
        let (first, lost) =
            tokio::join!(rpc.call("first", json!({})), rpc.call("pending", json!({})));
        assert_eq!(first.unwrap(), "accepted");
        let error = lost.unwrap_err().to_string();
        assert!(error.contains("peer close frame") && error.contains("UNKNOWN"));
        assert_eq!(rpc.events.recv().await.unwrap()["method"], "turn/completed");
        assert!(rpc.events.recv().await.is_none());
        let again = rpc
            .call("after-close", json!({}))
            .await
            .unwrap_err()
            .to_string();
        assert!(again.contains("peer close frame") && again.contains("not queued"));
        assert!(before.elapsed() < Duration::from_secs(1));
        peer.await.unwrap();
    }

    struct BrokenWrite(DuplexStream);
    impl AsyncRead for BrokenWrite {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Pin::new(&mut self.0).poll_read(cx, buf)
        }
    }
    impl AsyncWrite for BrokenWrite {
        fn poll_write(
            self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
            _: &[u8],
        ) -> Poll<io::Result<usize>> {
            Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "private writer detail",
            )))
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn write_io_failure_wakes_in_flight_and_future_calls_without_response_timeout() {
        let (a, _peer_still_open) = tokio::io::duplex(128);
        let socket = WebSocketStream::from_raw_socket(BrokenWrite(a), Role::Client, None).await;
        let mut rpc = Rpc::from_socket(socket);
        let before = tokio::time::Instant::now();
        let err = rpc
            .call("start", json!({"input":"private request"}))
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("write failed") && err.contains("UNKNOWN"));
        assert!(!err.contains("private"));
        assert!(rpc.events.recv().await.is_none());
        assert!(
            rpc.call("new", json!({}))
                .await
                .unwrap_err()
                .to_string()
                .contains("not queued")
        );
        assert!(before.elapsed() < Duration::from_secs(1));
    }
}
