use super::*;
use std::{collections::VecDeque, rc::Weak};
use tokio::sync::Notify;

#[derive(Default, Clone)]
pub(in crate::server) struct Feed(Rc<Queue>);
#[derive(Default)]
struct Queue {
    events: RefCell<VecDeque<Value>>,
    ready: Notify,
}
#[derive(Default)]
pub(super) struct Subscriptions(RefCell<BTreeMap<String, (String, Weak<Queue>)>>);

impl Feed {
    pub(in crate::server) async fn next(&self) -> Value {
        loop {
            if let Some(event) = self.0.events.borrow_mut().pop_front() {
                return json!({"method":event["event"],"params":event});
            }
            self.0.ready.notified().await;
        }
    }
}
impl Subscriptions {
    pub fn subscribe(&self, feed: &Feed, snapshot: Value, generation: &str) -> Result<Value> {
        let mut list = self.0.borrow_mut();
        list.retain(|_, (_, w)| w.strong_count() > 0);
        let weak = Rc::downgrade(&feed.0);
        ensure!(
            list.values().filter(|(_, w)| w.ptr_eq(&weak)).count() < 16,
            err("CAPACITY_EXCEEDED")
        );
        let sub = uid();
        list.insert(sub.clone(), (text(&snapshot, "swarmId")?.into(), weak));
        Ok(
            json!({"subscriptionId":sub,"hostGeneration":generation,"baselineEventSeq":snapshot["eventSeq"],"snapshot":snapshot}),
        )
    }
    pub fn unsubscribe(&self, feed: &Feed, sub: &str) -> Value {
        let mut list = self.0.borrow_mut();
        if list
            .get(sub)
            .is_some_and(|(_, w)| w.ptr_eq(&Rc::downgrade(&feed.0)))
        {
            list.remove(sub);
            feed.0
                .events
                .borrow_mut()
                .retain(|v| v["subscriptionId"] != sub);
        }
        json!({"closed":true})
    }
    pub fn send(&self, event: Value) -> Result<()> {
        let mut list = self.0.borrow_mut();
        list.retain(|_, (_, w)| w.strong_count() > 0);
        for (sub, (id, weak)) in list.iter() {
            if event["swarmId"] != *id {
                continue;
            }
            let Some(queue) = weak.upgrade() else {
                continue;
            };
            let mut items = queue.events.borrow_mut();
            let mut next = event.clone();
            next["subscriptionId"] = json!(sub);
            if items.iter().filter(|v| v["subscriptionId"] == *sub).count() >= 16 {
                items.retain(|v| v["subscriptionId"] != *sub);
                next = json!({"event":event["event"],"hostGeneration":event["hostGeneration"],"swarmId":id,"subscriptionId":sub,"eventSeq":event["eventSeq"],"resyncRequired":true,"latestEventSeq":event["eventSeq"]});
            }
            items.push_back(payload::sanitize_and_bound_swarm_payload(next, true)?);
            queue.ready.notify_one();
        }
        Ok(())
    }
}
impl Bus {
    pub fn emit(&self, id: &str, mut event: Value) -> Result<i64> {
        let seq=self.store.0.query_row("UPDATE swarms SET event_seq=event_seq+1,updated_at_ms=? WHERE swarm_id=? RETURNING event_seq",params![now(),id],|r|r.get::<_,i64>(0))?;
        event["eventSeq"] = json!(seq);
        event["swarmId"] = json!(id);
        event["hostGeneration"] = json!(self.generation);
        self.subscriptions.send(event)?;
        Ok(seq)
    }
    pub fn updated(&self, id: &str) -> Result<i64> {
        let state = self.snapshot(id, false)?;
        self.emit(id,json!({"event":"swarm.updated","status":state["status"],"metaRevision":state["metaRevision"],"plan":state["plan"],"openAsks":state["openAsks"]}))
    }
    pub fn member_changed(&self, id: &str, name: &str) -> Result<()> {
        let mut m = self.store.member(id, name)?;
        let obj = m.as_object_mut().unwrap();
        obj.remove("role");
        obj.remove("runtimeKind");
        m["event"] = json!("swarm.member.stateChanged");
        self.emit(id, m)?;
        Ok(())
    }
    pub fn snapshot(&self, id: &str, retired: bool) -> Result<Value> {
        let mut state = self.store.snapshot(id, retired)?;
        let mut asks = vec![];
        for ((sid, _), pending) in self.interactions.borrow().iter() {
            if sid == id {
                asks.extend(pending.iter().cloned());
            }
        }
        let board = state["openAsks"].as_array_mut().unwrap();
        board.extend(asks);
        if board.len() > 64 {
            board.truncate(64);
            state["truncated"] = json!(true);
        }
        Ok(state)
    }
    pub fn post(&self, id: &str, p: &Value, caller: Option<&str>) -> Result<Value> {
        let (board, seq) = if let Some(m) = self.store.post(id, p, caller)? {
            let mut delta = json!({});
            if m["ask"].is_object() {
                let mut ask = m["ask"].clone();
                ask.as_object_mut().unwrap().remove("status");
                ask["source"] = json!("board_ask");
                delta["added"] = json!([ask]);
            }
            if let Some(a) = p.get("resolveAskId") {
                delta["removedAskIds"] = json!([a]);
            }
            let seq=self.emit(id,json!({"event":"swarm.board.posted","boardSeq":m["boardSeq"],"message":m,"openAsksDelta":delta}))?;
            (m["boardSeq"].clone(), seq)
        } else {
            (
                self.snapshot(id, false)?["boardSeq"].clone(),
                self.updated(id)?,
            )
        };
        Ok(json!({"eventSeq":seq,"boardSeq":board}))
    }
}
