use super::*;
use tokio::sync::broadcast;

struct Subscription {
    page: Rc<Page>,
    receiver: broadcast::Receiver<Value>,
    sequence: u64,
    stream: Option<Value>,
}
#[derive(Default)]
pub(in crate::server) struct Subscriptions(BTreeMap<String, Subscription>);
impl Subscriptions {
    pub fn open(&mut self, page: Rc<Page>, params: &Value, frames: bool) -> Result<Value> {
        ensure!(self.0.len() < 32, "LIMIT_EXCEEDED");
        let id = uuid();
        let state = page.snapshot();
        ensure!(state["phase"] != "closed", "STALE_GENERATION");
        let mut result = json!({"subscriptionId":id,"sequence":0,"state":state});
        let mut stream = None;
        if params["frames"] == true {
            ensure!(frames, "FORBIDDEN");
            ensure!(
                self.0.values().filter(|s| s.stream.is_some()).count() < 2,
                "LIMIT_EXCEEDED"
            );
            result["stream"] = json!({"streamId":uuid(),"codec":"jpeg","maxBytes":524288,"maxFps":params["maxFps"].as_u64().unwrap_or(5)});
            if params["codec"] == "hybrid" {
                result["stream"]["codec"] = json!("hybrid");
                result["stream"]["maxBytes"] = json!(8388608);
            }
            stream = Some(result["stream"].clone());
        }
        self.0.insert(
            id,
            Subscription {
                receiver: page.updates.subscribe(),
                page,
                sequence: 0,
                stream,
            },
        );
        Ok(result)
    }
    pub fn close(&mut self, project: &str, id: &str) -> Result<bool> {
        if let Some(sub) = self.0.get(id) {
            ensure!(
                sub.page.snapshot()["fence"]["page"]["target"]["projectId"] == project,
                "FORBIDDEN"
            );
        }
        Ok(self.0.remove(id).is_some())
    }
    pub fn poll(&mut self, host: &Host) -> Result<Vec<Value>> {
        let mut events = vec![];
        for (id, s) in &mut self.0 {
            // 清理期间页面暂时不可访问，保留队列，解锁后重新鉴权再投递关闭事件。
            if host
                .browsers()
                .profile(&s.page.project)
                .exclusive
                .try_lock()
                .is_err()
            {
                continue;
            }
            s.page.current(host, s.stream.is_some())?;
            loop {
                let update = match s.receiver.try_recv() {
                    Ok(update) => update,
                    Err(broadcast::error::TryRecvError::Empty) => break,
                    Err(_) => {
                        s.sequence += 1;
                        events.push(json!({"event":"browser.invalidated","subscriptionId":id,"sequence":s.sequence,"reason":"blocked"}));
                        break;
                    }
                };
                s.sequence += 1;
                events.push(json!({"event":"browser.updated","subscriptionId":id,"sequence":s.sequence,"state":update["state"],"cause":update["cause"]}));
            }
        }
        for event in &events {
            if event["event"] == "browser.invalidated" || event["state"]["owner"] == "closed" {
                self.0.remove(event["subscriptionId"].as_str().unwrap());
            }
        }
        Ok(events)
    }
    pub fn streams(&self) -> impl Iterator<Item = (&str, Rc<Page>, &Value)> {
        self.0
            .iter()
            .filter_map(|(id, s)| Some((id.as_str(), s.page.clone(), s.stream.as_ref()?)))
    }
}
