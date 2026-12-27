#![cfg(feature = "ws")]

use areal_client_transport::ws_coalescer::CoalescingEventChannel;
use serde_json::{Value, json};
use std::{
    pin::pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Wake, Waker},
};
use tokio::sync::mpsc::error::TrySendError::{Closed, Full};

fn delta(item: &str, text: &str) -> Value {
    json!({"method":"item/agentMessage/delta", "params":{
        "threadId":"t", "turnId":"turn", "itemId":item, "delta":text
    }})
}

#[tokio::test]
async fn only_adjacent_deltas_merge_even_at_capacity() {
    let (tx, mut rx) = CoalescingEventChannel::bounded(2);
    assert_eq!((tx.max_capacity(), rx.max_capacity()), (2, 2));
    tx.try_send(delta("a", "first")).unwrap();
    tx.try_send(delta("b", "he")).unwrap();
    tx.try_send(delta("b", "llo")).unwrap();
    let other = delta("a", "last");
    assert_eq!(tx.try_send(other.clone()), Err(Full(other)));
    drop(tx);
    assert_eq!(rx.recv().await, Some(delta("a", "first")));
    assert_eq!(rx.recv().await, Some(delta("b", "hello")));
    assert_eq!(rx.recv().await, None);
}

#[derive(Default)]
struct Signal(AtomicBool);

impl Wake for Signal {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::SeqCst);
    }
}

// 分开验证唤醒与唤醒后的结果，避免手动再轮询掩盖漏通知。
fn after_wake<F: Future>(future: F, trigger: impl FnOnce()) -> F::Output {
    let signal = Arc::new(Signal::default());
    let waker = Waker::from(signal.clone());
    let mut cx = Context::from_waker(&waker);
    let mut future = pin!(future);
    assert!(future.as_mut().poll(&mut cx).is_pending());
    trigger();
    assert!(signal.0.load(Ordering::SeqCst));
    match future.poll(&mut cx) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("still blocked after wake"),
    }
}

#[test]
fn full_queue_wakes_sender_on_space_or_close() {
    let (tx, mut rx) = CoalescingEventChannel::bounded(1);
    tx.try_send(json!(1)).unwrap();
    after_wake(tx.send(json!(2)), || {
        let mut cx = Context::from_waker(Waker::noop());
        assert_eq!(pin!(rx.recv()).poll(&mut cx), Poll::Ready(Some(json!(1))));
    })
    .unwrap();
    assert_eq!(after_wake(tx.send(json!(3)), || drop(rx)), Err(json!(3)));
    assert_eq!(tx.try_send(json!(4)), Err(Closed(json!(4))));
}

#[test]
fn sender_drop_wakes_empty_receiver() {
    let (tx, mut rx) = CoalescingEventChannel::bounded(1);
    assert_eq!(after_wake(rx.recv(), || drop(tx)), None);
}
