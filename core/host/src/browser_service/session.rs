use super::*;
use tokio::sync::broadcast;

struct Subscription {
    page: Rc<Page>,
    receiver: broadcast::Receiver<Value>,
    sequence: u64,
    stream: Option<Value>,
    last_navigation: Option<Value>,
}
#[derive(Default)]
pub(in crate::server) struct Subscriptions(BTreeMap<String, Subscription>);
fn navigation_for(stream: Option<&Value>, update: &Value) -> Option<Value> {
    let stream = stream?;
    if stream["codec"] != "hybrid" || stream["streamId"] != update["streamId"] {
        return None;
    }
    let nav: areal_protocol::host::BrowserNavigation =
        serde_json::from_value(update["navigation"].clone()).ok()?;
    if nav.title.chars().count() > 512 || nav.url.len() > 8192 {
        return None;
    }
    if nav.url != "about:blank" {
        let url = url::Url::parse(&nav.url).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || url.as_str() != nav.url
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
    }
    Some(json!(nav))
}

#[cfg(test)]
#[test]
fn navigation_only_reaches_the_matching_interactive_stream() {
    let stream = json!({"codec":"hybrid","streamId":"live"});
    let nav = json!({"url":"https://example.org/b","title":"B","canGoBack":true,"canGoForward":false,"inspecting":false});
    let mut update = json!({"streamId":"live","navigation":nav});
    assert_eq!(navigation_for(Some(&stream), &update), Some(nav));
    assert_eq!(navigation_for(None, &update), None);
    for other in [
        json!({"codec":"jpeg","streamId":"live"}),
        json!({"codec":"hybrid","streamId":"old"}),
    ] {
        assert_eq!(navigation_for(Some(&other), &update), None);
    }
    for url in ["file:///private", "https://u:p@example.org/"] {
        update["navigation"]["url"] = json!(url);
        assert_eq!(navigation_for(Some(&stream), &update), None);
    }
}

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
                last_navigation: None,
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
                let mut event = json!({"event":"browser.updated","subscriptionId":id,"state":update["state"],"cause":update["cause"]});
                // 网址和标题只发给请求该帧的本机交互订阅，不能进入共享状态或持久回执。
                if update.get("navigation").is_some() {
                    let Some(nav) = navigation_for(s.stream.as_ref(), &update) else {
                        continue;
                    };
                    if update["state"]["fence"] != s.page.snapshot()["fence"] {
                        continue;
                    }
                    event["navigation"] = nav;
                    if s.last_navigation.as_ref() == Some(&event) {
                        continue;
                    }
                    s.last_navigation = Some(event.clone());
                }
                s.sequence += 1;
                event["sequence"] = json!(s.sequence);
                events.push(event);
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
