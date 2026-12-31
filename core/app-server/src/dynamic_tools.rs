//! Connection-scoped server requests. Replies from another connection cannot satisfy a call.
use super::*;
use areal_engine::tools::DynamicToolHost;
use areal_protocol::DynamicToolResponse;
use std::sync::{
    Mutex as StdMutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use tokio::sync::oneshot;

type Reply = oneshot::Sender<anyhow::Result<Value>>;
struct PendingReply {
    sender: Reply,
    prepare: bool,
}
static CONNECTION_ID: AtomicU64 = AtomicU64::new(1);

pub(super) struct ToolHost {
    pub sequence: u64,
    pub(super) local: Option<Arc<dyn DynamicToolHost>>,
    id: String,
    identity: String,
    callback_item_id: AtomicBool,
    next: AtomicU64,
    tx: connection_transport::OutboundSender,
    stop: ConnectionStop,
    pending: StdMutex<HashMap<String, PendingReply>>,
}
impl ToolHost {
    pub fn provider(self: &Arc<Self>) -> Arc<dyn DynamicToolHost> {
        self.local.clone().unwrap_or_else(|| self.clone())
    }

    #[cfg(test)]
    pub fn new(tx: connection_transport::OutboundSender, stop: ConnectionStop) -> Arc<Self> {
        Self::authenticated(tx, stop, "trusted-embedded-host".into())
    }
    pub fn authenticated(
        tx: connection_transport::OutboundSender,
        stop: ConnectionStop,
        identity: String,
    ) -> Arc<Self> {
        let sequence = CONNECTION_ID.fetch_add(1, Ordering::Relaxed);
        Arc::new(Self {
            sequence,
            local: None,
            id: format!(
                "client-{}-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                sequence
            ),
            identity,
            callback_item_id: AtomicBool::new(false),
            next: AtomicU64::new(1),
            tx,
            stop,
            pending: StdMutex::new(HashMap::new()),
        })
    }
    pub fn enable_callback_item_id(&self) {
        self.callback_item_id.store(true, Ordering::Relaxed);
    }
    pub fn respond(&self, response: Value) {
        let Some(id) = response["id"].as_str() else {
            return;
        };
        let Some(reply) = self.pending.lock().unwrap().remove(id) else {
            return;
        };
        let result = if response.get("error").is_some() || response.get("result").is_none() {
            Err(anyhow::anyhow!(if reply.prepare {
                "host prepare failed before execution; dispatch is not_sent"
            } else {
                "dynamic tool client returned an RPC error or malformed reply; outcome is UNKNOWN"
            }))
        } else {
            Ok(response["result"].clone())
        };
        let _ = reply.sender.send(result);
    }
}

struct Pending<'a> {
    host: &'a ToolHost,
    id: String,
}
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.host.pending.lock().unwrap().remove(&self.id).is_some() {
            // Best effort only: a remote client may already have committed a side effect.
            let _ = self
                .host
                .tx
                .try_send(Outbound::Message(areal_protocol::notification(
                    "areal/tool/cancelled",
                    json!({"requestId":self.id}),
                )));
        }
    }
}

#[async_trait::async_trait]
impl DynamicToolHost for ToolHost {
    fn id(&self) -> &str {
        &self.id
    }
    fn identity(&self) -> &str {
        &self.identity
    }
    fn is_closed(&self) -> bool {
        self.stop.token.is_cancelled()
    }
    async fn host_status(
        &self,
        cancel: CancellationToken,
    ) -> anyhow::Result<Option<areal_protocol::desktop::HostUpdateStatus>> {
        let value = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            self.request("areal/host/status", json!({}), cancel),
        )
        .await??;
        Ok(serde_json::from_value(value)?)
    }
    async fn prepare_schedule(
        &self,
        params: Value,
        cancel: CancellationToken,
    ) -> anyhow::Result<Value> {
        tokio::time::timeout(
            std::time::Duration::from_secs(12),
            self.request("areal/task/prepare", params, cancel),
        )
        .await
        .map_err(|_| anyhow::anyhow!("schedule preparation timed out; execution not started"))?
    }
    async fn prepare_browser(
        &self,
        params: Value,
        cancel: CancellationToken,
    ) -> anyhow::Result<Option<Value>> {
        let mut params = params;
        if let Some(marker) = params
            .as_object_mut()
            .and_then(|p| p.remove("discoverProvider"))
        {
            anyhow::ensure!(
                marker == true && params["arguments"]["operation"] == "describe",
                "invalid browser discovery"
            );
            // Legacy direct owners wait for approval and cannot answer discovery.
            if !self.callback_item_id.load(Ordering::Relaxed) {
                return Ok(None);
            }
            // Discovery carries no execution ledger item. Preset prepare keeps its item.
            params.as_object_mut().unwrap().remove("itemId");
        }
        Ok(Some(
            tokio::time::timeout(
                std::time::Duration::from_secs(12),
                self.request("areal/browser/prepare", params, cancel),
            )
            .await
            .map_err(|_| {
                anyhow::anyhow!("browser prepare timed out before execution; dispatch is not_sent")
            })??,
        ))
    }

    async fn wait_closed(&self) {
        self.stop.token.cancelled().await;
    }
    async fn call(
        &self,
        params: Value,
        cancel: CancellationToken,
    ) -> anyhow::Result<DynamicToolResponse> {
        let value = self.request("item/tool/call", params, cancel).await?;
        serde_json::from_value(value).map_err(Into::into)
    }
}

impl ToolHost {
    async fn request(
        &self,
        method: &str,
        mut params: Value,
        cancel: CancellationToken,
    ) -> anyhow::Result<Value> {
        anyhow::ensure!(!self.is_closed(), "dynamic tool client disconnected");
        // 旧版回调的 schema 拒绝额外字段；只向此连接明确接受的客户端发出账本身份。
        if matches!(method, "item/tool/call" | "areal/browser/prepare")
            && !self.callback_item_id.load(Ordering::Relaxed)
            && let Some(fields) = params.as_object_mut()
        {
            fields.remove("itemId");
        }
        let id = format!(
            "areal-tool/{}/{}",
            self.id,
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(
            id.clone(),
            PendingReply {
                sender: tx,
                prepare: matches!(method, "areal/browser/prepare" | "areal/task/prepare"),
            },
        );
        let _pending = Pending {
            host: self,
            id: id.clone(),
        };
        if !self.stop.enqueue(
            &self.tx,
            Outbound::Message(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})),
        ) {
            anyhow::bail!("dynamic tool client delivery failed");
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => anyhow::bail!("dynamic tool request cancelled"),
            _ = self.stop.token.cancelled() => anyhow::bail!("dynamic tool client disconnected"),
            result = rx => result?,
        }
    }
}
