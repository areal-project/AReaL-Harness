use areal_protocol::delta::try_coalesce_delta_event;
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::sync::{Notify, mpsc::error::TrySendError};

struct Queue {
    capacity: usize,
    state: Mutex<State>,
    item_ready: Notify,
    space_ready: Notify,
}

#[derive(Default)]
struct State {
    events: VecDeque<Value>,
    // 每端只有一个所有者，任一端释放即停止写入，接收端仍可读完积压事件。
    closed: bool,
}

pub struct CoalescingEventChannel(Arc<Queue>);
pub struct EventReceiver(Arc<Queue>);

impl CoalescingEventChannel {
    pub fn bounded(capacity: usize) -> (Self, EventReceiver) {
        assert!(capacity > 0);
        let queue = Arc::new(Queue {
            capacity,
            state: Mutex::default(),
            item_ready: Notify::new(),
            space_ready: Notify::new(),
        });
        (Self(queue.clone()), EventReceiver(queue))
    }

    pub fn max_capacity(&self) -> usize {
        self.0.capacity
    }

    pub fn try_send(&self, value: Value) -> Result<(), TrySendError<Value>> {
        let mut state = self.0.state.lock().unwrap();
        if state.closed {
            return Err(TrySendError::Closed(value));
        }
        if let Some(tail) = state.events.back_mut()
            && try_coalesce_delta_event(tail, &value)
        {
            return Ok(());
        }
        if state.events.len() >= self.0.capacity {
            return Err(TrySendError::Full(value));
        }
        state.events.push_back(value);
        drop(state);
        self.0.item_ready.notify_one();
        Ok(())
    }

    pub async fn send(&self, mut value: Value) -> Result<(), Value> {
        loop {
            let notified = self.0.space_ready.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match self.try_send(value) {
                Ok(()) => return Ok(()),
                Err(TrySendError::Closed(v)) => return Err(v),
                Err(TrySendError::Full(v)) => value = v,
            }
            notified.await;
        }
    }
}

impl Drop for CoalescingEventChannel {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().closed = true;
        self.0.item_ready.notify_one();
    }
}

impl EventReceiver {
    pub fn max_capacity(&self) -> usize {
        self.0.capacity
    }

    pub async fn recv(&mut self) -> Option<Value> {
        loop {
            {
                let mut state = self.0.state.lock().unwrap();
                if let Some(item) = state.events.pop_front() {
                    drop(state);
                    self.0.space_ready.notify_one();
                    return Some(item);
                }
                if state.closed {
                    return None;
                }
            }
            self.0.item_ready.notified().await;
        }
    }
}

impl Drop for EventReceiver {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        state.closed = true;
        state.events.clear();
        drop(state);
        self.0.space_ready.notify_waiters();
    }
}
