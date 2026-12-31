//! The Send half has no access to Host or its project admission gates. Each
//! callback runs independently on the LocalSet so Swarm can call back into Core.
use super::*;
use areal_engine::tools::DynamicToolHost;
use tokio_util::sync::CancellationToken;

struct HostToolEnvelope {
    method: &'static str,
    params: Value,
    reply: oneshot::Sender<Result<Value>>,
}
struct HostToolProvider {
    project_id: String,
    generation: String,
    sender: mpsc::Sender<HostToolEnvelope>,
    closed: CancellationToken,
}
impl HostToolProvider {
    async fn request(
        &self,
        method: &'static str,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        ensure!(
            !self.project_id.is_empty() && !self.is_closed(),
            "Host tools unavailable"
        );
        self.sender
            .try_send(HostToolEnvelope {
                method,
                params,
                reply,
            })
            .map_err(|_| unavailable())?;
        tokio::select! {
            _=cancel.cancelled()=>anyhow::bail!("tool cancelled; outcome UNKNOWN"),
            _=self.closed.cancelled()=>Err(unavailable()),
            value=rx=>value.map_err(|_|unavailable())?,
        }
    }
}
#[async_trait::async_trait]
impl DynamicToolHost for HostToolProvider {
    fn id(&self) -> &str {
        &self.generation
    }
    fn identity(&self) -> &str {
        "desktop-owner"
    }
    fn is_closed(&self) -> bool {
        self.closed.is_cancelled() || self.sender.is_closed()
    }
    async fn wait_closed(&self) {
        self.closed.cancelled().await
    }
    async fn host_status(
        &self,
        cancel: CancellationToken,
    ) -> Result<Option<areal_protocol::desktop::HostUpdateStatus>> {
        let value = tokio::time::timeout(
            Duration::from_secs(5),
            self.request("areal/host/status", json!({}), cancel),
        )
        .await??;
        Ok(serde_json::from_value(value)?)
    }
    async fn schedule_postbacks(
        &self,
        thread: &str,
        turn: &str,
        cancel: CancellationToken,
    ) -> Result<Option<Value>> {
        let reply=self.prepare_schedule(json!({"intent":"scheduleControl","operation":"admitPostbacks","source":thread,"params":{"turnId":turn}}),cancel).await?;
        Ok(reply.get("postbacks").cloned())
    }
    async fn prepare_schedule(&self, params: Value, cancel: CancellationToken) -> Result<Value> {
        tokio::time::timeout(
            Duration::from_secs(12),
            self.request("areal/task/prepare", params, cancel),
        )
        .await?
    }
    async fn prepare_browser(
        &self,
        mut params: Value,
        cancel: CancellationToken,
    ) -> Result<Option<Value>> {
        if let Some(marker) = params
            .as_object_mut()
            .and_then(|p| p.remove("discoverProvider"))
        {
            ensure!(
                marker == true && params["arguments"]["operation"] == "describe",
                "invalid browser discovery"
            );
            params.as_object_mut().unwrap().remove("itemId");
        }
        Ok(Some(
            tokio::time::timeout(
                Duration::from_secs(12),
                self.request("areal/browser/prepare", params, cancel),
            )
            .await??,
        ))
    }
    async fn call(
        &self,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<areal_protocol::DynamicToolResponse> {
        Ok(serde_json::from_value(
            self.request("item/tool/call", params, cancel).await?,
        )?)
    }
}

async fn handle(host: Rc<Host>, connection: Rc<CoreSession>, envelope: HostToolEnvelope) {
    let HostToolEnvelope {
        method,
        params,
        reply,
    } = envelope;
    if reply.is_closed() {
        return;
    }
    let result = if connection.swarm.get() {
        super::super::swarm::callback(&host, &connection, method, &params).await
    } else {
        callback(&host, &connection, method, &params)
            .await
            .and_then(|result| {
                if method == "areal/host/status" {
                    ensure!(connection.shared_current(&host), unavailable());
                } else if !(method == "item/tool/call" && params["tool"] == "browser_v1") {
                    connection.require_current(&host)?;
                }
                Ok(result)
            })
    };
    let _ = reply.send(result);
}

pub(super) async fn drive(
    host: Rc<Host>,
    connection: Rc<CoreSession>,
    mut messages: mpsc::Receiver<Value>,
) -> &'static str {
    let (sender, mut tools) = mpsc::channel(MAX_PENDING);
    let closed = CancellationToken::new();
    let _guard = closed.clone().drop_guard();
    let provider = Arc::new(HostToolProvider {
        project_id: connection.project_id.clone(),
        generation: format!(
            "{}/{}",
            connection.service.identity.generation, connection.connection_id
        ),
        sender,
        closed,
    });
    let Ok(port) = areal_local_service::engine(&connection.service) else {
        return "project_closed";
    };
    let mut session = port.session(Some(provider));
    drop(port);
    let mut callbacks = JoinSet::new();
    loop {
        tokio::select! {
            envelope=tools.recv(), if callbacks.len()<MAX_PENDING=>{
                let Some(envelope)=envelope else{return "host_tools_closed";};
                callbacks.spawn_local(handle(host.clone(),connection.clone(),envelope));
            }
            _=callbacks.join_next(),if !callbacks.is_empty()=>{}
            _=connection.catalog.requested.notified(),if !connection.catalog.loading.get() && callbacks.len()<MAX_PENDING=>{
                let host=host.clone();
                let connection=connection.clone();
                connection.catalog.loading.set(true);
                callbacks.spawn_local(async move{connection_catalog::hydrate(&host,&connection).await;});
            }
            request=messages.recv()=>{
                let Some(request)=request else{return "outgoing_closed";};
                if session.requests.try_send(request).is_err(){return "engine_capacity";}
            }
            value=session.recv()=>{
                let Some(value)=value else{return "engine_closed";};
                if value.get("method").is_some(){
                    if connection.swarm.get(){super::super::swarm::invalidate(&host,&connection,&value);}
                    else{publish_event(&host,&connection,value);}
                }else{deliver_reply(&host,&connection,value);}
            }
        }
    }
}
