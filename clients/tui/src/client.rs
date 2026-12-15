use crate::transport::{Diagnostics, Failure};
use anyhow::{Context, Result};
use areal_protocol::notification;
use futures_util::{Sink, SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex as StdMutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{Notify, mpsc},
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Error as WsError, Message},
};

const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
const EVENT_QUEUE_CAPACITY: usize = 256;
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
    fn max_capacity(&self) -> usize {
        self.inner.capacity
    }

    fn try_send(&self, value: Value) -> Result<(), mpsc::error::TrySendError<Value>> {
        let mut state = self.inner.state.lock().unwrap();
        if !state.1 {
            return Err(mpsc::error::TrySendError::Closed(value));
        }
        // 主循环尚未消费时，将同一条目的连续流式增量在队尾原地合并，防止终端刷新或调度抖动冲爆队列。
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

pub(crate) struct EventReceiver {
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
    async fn recv(&mut self) -> Option<Value> {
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

pub(crate) enum EventSource {
    Coalescing(EventReceiver),
    #[cfg(test)]
    Plain(mpsc::Receiver<Value>),
}

impl EventSource {
    async fn recv(&mut self) -> Option<Value> {
        match self {
            Self::Coalescing(rx) => rx.recv().await,
            #[cfg(test)]
            Self::Plain(rx) => rx.recv().await,
        }
    }

    #[cfg(test)]
    pub(super) fn max_capacity(&self) -> usize {
        match self {
            Self::Coalescing(rx) => rx.inner.capacity,
            Self::Plain(rx) => rx.max_capacity(),
        }
    }
}

pub(crate) struct Client {
    pub(crate) tx: mpsc::Sender<Value>,
    rx: EventSource,
    next: u64,
    end: Arc<OnceLock<Failure>>,
    diagnostics: Diagnostics,
}

async fn write_frame<W: Sink<Message, Error = WsError> + Unpin>(
    sink: &mut W,
    message: Message,
    operation: &'static str,
) -> Result<(), Failure> {
    tokio::time::timeout(WRITE_TIMEOUT, sink.send(message))
        .await
        .map_err(|_| Failure::timeout(operation))?
        .map_err(|e| Failure::websocket(operation, &e))
}

impl Client {
    pub(crate) async fn connect(
        endpoint: &str,
        auth_file: Option<&std::path::Path>,
    ) -> Result<Self> {
        Self::connect_with_opt_out(endpoint, auth_file, &[]).await
    }

    pub(crate) async fn connect_with_opt_out(
        endpoint: &str,
        auth_file: Option<&std::path::Path>,
        opt_out_notifications: &[&str],
    ) -> Result<Self> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut diagnostics = Diagnostics::from_env();
        let mut request = endpoint
            .into_client_request()
            .map_err(|e| diagnostics.report(Failure::websocket("connect", &e)))?;
        if let Some(path) = auth_file {
            let config: Value = serde_json::from_slice(&std::fs::read(path)?)?;
            let token = config["principals"][0]["token"]
                .as_str()
                .context("missing authentication token")?;
            request
                .headers_mut()
                .insert("authorization", format!("Bearer {token}").parse()?);
        }
        // Core 下行响应与 turn/completed 通知受 MAX_RESPONSE_BYTES (64 MiB) 约束，接收上限须与之对称。
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
            .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(180),
            tokio_tungstenite::connect_async_with_config(request, Some(config), false),
        )
        .await
        .map_err(|_| diagnostics.report(Failure::timeout("connect")))?
        .map_err(|e| diagnostics.report(Failure::websocket("connect", &e)))?;
        let mut client = Self::from_socket(socket, diagnostics);
        let init_params = if opt_out_notifications.is_empty() {
            json!({"clientInfo":{"name":"areal_tui","version":env!("CARGO_PKG_VERSION")}})
        } else {
            json!({
                "clientInfo":{"name":"areal_tui","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{"optOutNotificationMethods":opt_out_notifications}
            })
        };
        let init = client.send("initialize", init_params)?;
        let reply = tokio::time::timeout(Duration::from_secs(10), client.recv()).await??;
        anyhow::ensure!(
            reply["id"] == init && reply.get("result").is_some(),
            "invalid Core initialize reply"
        );
        if client
            .tx
            .send(notification("initialized", json!({})))
            .await
            .is_err()
        {
            return Err(client.disconnected().into());
        }
        Ok(client)
    }

    fn from_socket<S>(socket: WebSocketStream<S>, diagnostics: Diagnostics) -> Self
    where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let (tx, mut requests) = mpsc::channel::<Value>(64);
        let (events, rx) = event_channel(EVENT_QUEUE_CAPACITY);
        let end = Arc::<OnceLock<Failure>>::default();
        let observed = end.clone();
        tokio::spawn(async move {
            let (mut sink, mut stream) = socket.split();
            let mut last = None;
            let failure = loop {
                tokio::select! {
                    request = requests.recv() => {
                        let Some(request) = request else {
                            let _ = tokio::time::timeout(CLOSE_TIMEOUT, sink.close()).await;
                            return;
                        };
                        if let Err(e) = write_frame(&mut sink, Message::Text(request.to_string().into()), "request").await { break e; }
                    }
                    event = stream.next() => match event {
                        Some(Ok(Message::Text(text))) => {
                            let Ok(value) = serde_json::from_str::<Value>(&text) else { break Failure::new("invalid_json", "read", "invalid_message"); };
                            if value.get("id").is_some() && value.get("method").is_some() {
                                let reply = areal_protocol::response(value["id"].clone(), Err(areal_protocol::RpcError::method()));
                                if let Err(e) = write_frame(&mut sink, Message::Text(reply.to_string().into()), "rpc_reply").await { break e; }
                                continue;
                            }
                            match events.try_send(value) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    let _ = tokio::time::timeout(CLOSE_TIMEOUT, sink.close()).await;
                                    return;
                                }
                                Err(mpsc::error::TrySendError::Full(value)) => {
                                    last = Some(value);
                                    break Failure::queue_full(events.max_capacity());
                                }
                            }
                        }
                        Some(Ok(Message::Ping(bytes))) => {
                            if let Err(e) = write_frame(&mut sink, Message::Pong(bytes), "pong").await { break e; }
                        }
                        Some(Ok(Message::Close(frame))) => break Failure::peer_closed(frame.as_ref()),
                        None => break Failure::new("stream_eof", "read", "stream_ended"),
                        Some(Err(e)) => break Failure::websocket("read", &e),
                        _ => {}
                    }
                }
            };
            // 先发布首因，再关闭请求通道；已从 socket 读出的最后一帧仍排在之前的事件之后。
            let _ = observed.set(failure);
            drop(requests);
            drop(sink);
            drop(stream);
            if let Some(value) = last {
                let _ = events.send(value).await;
            }
        });
        Self {
            tx,
            rx: EventSource::Coalescing(rx),
            next: 1,
            end,
            diagnostics,
        }
    }

    pub(crate) async fn recv(&mut self) -> Result<Value, Failure> {
        self.rx.recv().await.ok_or_else(|| self.disconnected())
    }

    pub(crate) async fn close(mut self) {
        drop(self.tx);
        // 让后台任务发出 Close；即使对端已经离开，也不能改变已经收到的 Turn 终态。
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, async {
            while self.rx.recv().await.is_some() {}
        })
        .await;
    }

    fn disconnected(&mut self) -> Failure {
        self.diagnostics.report(
            self.end
                .get()
                .copied()
                .unwrap_or_else(|| Failure::new("event_stream_closed", "dispatch", "worker_ended")),
        )
    }

    #[cfg(test)]
    pub(crate) fn for_test(tx: mpsc::Sender<Value>, rx: mpsc::Receiver<Value>) -> Self {
        Self {
            tx,
            rx: EventSource::Plain(rx),
            next: 1,
            end: Arc::default(),
            diagnostics: Diagnostics::default(),
        }
    }

    pub(crate) async fn default_profile(
        &mut self,
    ) -> Result<Option<areal_protocol::desktop::VersionRef>> {
        let id = self.send("areal/profile/list", json!({}))?;
        let reply = tokio::time::timeout(Duration::from_secs(10), self.recv()).await??;
        anyhow::ensure!(
            reply["id"] == id && reply.get("error").is_none(),
            "cannot read remote Agent Profiles"
        );
        let profiles = reply["result"]["data"]
            .as_array()
            .context("invalid profile catalog")?;
        // 与 CLI 一致：仅自动绑定唯一候选，其余保留服务端默认行为。
        let [profile] = profiles.as_slice() else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_value(json!({
            "id":profile["id"],"revision":profile["revision"]
        }))?))
    }

    fn enqueue(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<u64, mpsc::error::TrySendError<Value>> {
        let id = self.next;
        self.tx
            .try_send(json!({"id":id,"method":method,"params":params}))?;
        self.next += 1;
        Ok(id)
    }

    pub(crate) fn enqueue_if_available(&mut self, method: &str, params: Value) -> Option<u64> {
        self.enqueue(method, params).ok()
    }

    // 观察期间的可选后续请求在连接已关闭时应先消费排队的权威回执。
    pub(crate) fn send_if_open(&mut self, method: &str, params: Value) -> Result<Option<u64>> {
        match self.enqueue(method, params) {
            Ok(id) => Ok(Some(id)),
            Err(mpsc::error::TrySendError::Closed(_)) => Ok(None),
            Err(mpsc::error::TrySendError::Full(_)) => Err(self
                .diagnostics
                .report(Failure::new(
                    "request_send_failed",
                    "request",
                    "request_queue_full",
                ))
                .into()),
        }
    }

    pub(crate) fn send(&mut self, method: &str, params: Value) -> Result<u64> {
        self.send_if_open(method, params)?
            .ok_or_else(|| self.disconnected().into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn endpoint_profile_selection_keeps_multi_profile_server_defaults() {
        for (profiles, expected) in [
            (json!([]), None),
            (json!([{"id":"only","revision":"v1"}]), Some("only")),
            (
                json!([{"id":"first","revision":"v1"},{"id":"second","revision":"v2"}]),
                None,
            ),
        ] {
            let (tx, mut requests) = mpsc::channel::<Value>(1);
            let (events, rx) = mpsc::channel::<Value>(1);
            let mut client = Client::for_test(tx, rx);
            let server = tokio::spawn(async move {
                let request = requests.recv().await.unwrap();
                assert_eq!(request["method"], "areal/profile/list");
                events
                    .send(json!({"id":request["id"],"result":{"data":profiles}}))
                    .await
                    .unwrap();
            });
            let selected = client.default_profile().await.unwrap();
            assert_eq!(selected.as_ref().map(|p| p.id.as_str()), expected);
            server.await.unwrap();
        }
    }
}

#[cfg(test)]
mod transport_tests;
