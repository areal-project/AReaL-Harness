use super::*;
use tokio::sync::broadcast;

#[derive(Clone, Default)]
pub(super) struct Navigation(Rc<RefCell<Option<Value>>>);

impl Navigation {
    pub(super) fn publish(&self, updates: &broadcast::Sender<Value>, update: Value) {
        // 在进入共享队列前去重，不能让静止页面占满其他订阅的 32 个槽位。
        let mut last = self.0.borrow_mut();
        if last.as_ref().is_some_and(|old| {
            old["state"]["fence"] == update["state"]["fence"]
                && old["navigation"] == update["navigation"]
        }) {
            return;
        }
        *last = Some(update.clone());
        let _ = updates.send(update);
    }
}

struct Subscription {
    page: Rc<Page>,
    receiver: broadcast::Receiver<Value>,
    sequence: u64,
    stream: Option<Value>,
    navigation: Navigation,
}
#[derive(Default)]
pub(in crate::server) struct Subscriptions(BTreeMap<String, Subscription>);
fn navigation_for(stream: Option<&Value>, update: &Value) -> Option<Value> {
    let stream = stream?;
    if stream["codec"] != "hybrid" || stream["streamId"] != update["streamId"] {
        return None;
    }
    let mut nav: areal_protocol::host::BrowserNavigation =
        serde_json::from_value(update["navigation"].clone()).ok()?;
    if nav.title.chars().count() > 512 {
        return None;
    }
    if nav.url != "about:blank" {
        // 地址不可展示时仍保留 Chromium 的历史能力，不向桌面泄漏地址或标题。
        let url = (nav.url.len() <= 8192)
            .then(|| url::Url::parse(&nav.url).ok())
            .flatten();
        if let Some(url) = &url
            && (!url.username().is_empty()
                || url.password().is_some()
                || !matches!(url.scheme(), "http" | "https" | "blob" | "data"))
        {
            return None;
        }
        if let Some(url) =
            url.filter(|u| matches!(u.scheme(), "http" | "https") && u.as_str().len() <= 8192)
        {
            nav.url = url.into();
        } else {
            nav.url.clear();
            nav.title.clear();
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

#[test]
fn idle_navigation_cannot_lag_poll_receivers() {
    let (updates, mut observer) = broadcast::channel(32);
    let mut desktop = updates.subscribe();
    let navigation = Navigation::default();
    let mut update = json!({"streamId":"live","state":{"fence":{"documentGeneration":1}},"navigation":{"title":"A"}});
    for _ in 0..65 {
        navigation.publish(&updates, update.clone());
    }
    assert_eq!(observer.try_recv().unwrap(), update);
    assert!(observer.is_empty());
    assert_eq!(desktop.try_recv().unwrap(), update);
    assert!(desktop.is_empty());
    update["navigation"]["title"] = json!("B");
    navigation.publish(&updates, update.clone());
    assert_eq!(desktop.try_recv().unwrap(), update);
    update["state"]["fence"]["documentGeneration"] = json!(2);
    navigation.publish(&updates, update.clone());
    assert_eq!(desktop.try_recv().unwrap(), update);
}

#[test]
fn navigation_normalizes_http_and_retains_history_for_undisplayable_urls() {
    let stream = json!({"codec":"hybrid","streamId":"live"});
    let mut update = json!({"streamId":"live","navigation":{"url":"https://EXAMPLE.org:443/a","title":"A","canGoBack":true,"canGoForward":false,"inspecting":false}});
    assert_eq!(
        navigation_for(Some(&stream), &update).unwrap()["url"],
        "https://example.org/a"
    );
    for raw in [
        "blob:https://example.org/a".to_owned(),
        "data:text/html,private".to_owned(),
        "https://example.org/".to_owned() + &"x".repeat(8192),
    ] {
        update["navigation"]["url"] = json!(raw);
        let safe = navigation_for(Some(&stream), &update).unwrap();
        assert_eq!(safe["url"], "");
        assert_eq!(safe["title"], "");
        assert_eq!(safe["canGoBack"], true);
    }
}

impl Client<'_> {
    pub async fn wait_for_poll(&self, tick: &mut tokio::time::Interval, paired: bool) {
        // 配对设备保持撤权检查频率。活跃帧和因清理锁暂缓投递的队列仍按原节拍重试。
        // 本机只观察状态时用临时接收端唤醒，取消等待不会消耗原队列里的事件。
        let listeners = {
            let subscriptions = self.subscriptions.borrow();
            (!paired
                && !subscriptions.is_empty()
                && subscriptions
                    .0
                    .values()
                    .all(|s| s.stream.is_none() && s.receiver.is_empty()))
            .then(|| {
                subscriptions
                    .0
                    .values()
                    .map(|s| s.receiver.resubscribe())
                    .collect::<Vec<_>>()
            })
        };
        if let Some(mut listeners) = listeners {
            let _ =
                futures_util::future::select_all(listeners.iter_mut().map(|s| Box::pin(s.recv())))
                    .await;
        } else {
            tick.tick().await;
        }
    }
}

impl Subscriptions {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn open(&mut self, page: Rc<Page>, params: &Value, frames: bool) -> Result<Value> {
        ensure!(self.0.len() < 32, "LIMIT_EXCEEDED");
        let id = uuid();
        let state = page.snapshot();
        ensure!(state["phase"] != "closed", "STALE_GENERATION");
        let mut result =
            json!({"subscriptionId":id,"sequence":0,"state":state,"pages":*page.tabs.borrow()});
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
                navigation: Navigation::default(),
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
                let mut event = json!({"event":"browser.updated","subscriptionId":id,"state":update["state"],"cause":update["cause"]});
                if let Some(pages) = update.get("pages") {
                    event["pages"] = pages.clone();
                }
                // 网址和标题只发给请求该帧的本机交互订阅，不能进入共享状态或持久回执。
                if update.get("navigation").is_some() {
                    let Some(nav) = navigation_for(s.stream.as_ref(), &update) else {
                        continue;
                    };
                    if update["state"]["fence"] != s.page.snapshot()["fence"] {
                        continue;
                    }
                    event["navigation"] = nav;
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
    pub(super) fn navigation(&self, id: &str) -> Navigation {
        self.0[id].navigation.clone()
    }
    pub fn streams(&self) -> impl Iterator<Item = (&str, Rc<Page>, &Value)> {
        self.0
            .iter()
            .filter_map(|(id, s)| Some((id.as_str(), s.page.clone(), s.stream.as_ref()?)))
    }
}
