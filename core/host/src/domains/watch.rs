use super::schema::DomainGrant;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    rc::{Rc, Weak},
};
use tokio::sync::Notify;

/// Per-connection active + pending domain watch cap, strictly independent of conversation `MAX_WATCHED` (`D2`).
pub const MAX_DOMAIN_WATCHES_PER_CONNECTION: usize = 4;
/// Maximum non-replaceable queued delta events per watch before sequence-gap invalidation (`D2`).
pub const MAX_NON_REPLACEABLE_DELTAS_PER_WATCH: usize = 16;
/// Maximum per-connection queued domain watch JSON bytes in Host memory (`D2`).
pub const MAX_DOMAIN_WATCH_QUEUED_BYTES: usize = 512 * 1024;
/// Reserved Relay encoded outbound headroom below `gateway/relay.rs` `SEND_BYTES` (1 MiB) so
/// control/recovery frames (`domain.receipt`, `domain.unsubscribe`, invalidations) never hit the 1 MiB cliff (`D2`).
pub const DOMAIN_WATCH_RELAY_HEADROOM_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WatchScopeBinding {
    Host {
        host_generation: String,
    },
    Project {
        canonical_project_id: String,
        caller_project_id: String,
        host_generation: String,
        observed_service_generation: Option<String>,
        explicit_service_generation: Option<String>,
    },
}

#[derive(Clone)]
struct QueuedWatchFrame {
    subscription_id: String,
    scope: WatchScopeBinding,
    required_grant: DomainGrant,
    replaceable: bool,
    invalidated: bool,
    encoded_len: usize,
    payload: Value,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SubLifecycle {
    /// Registered before snapshot read; buffers concurrent post-baseline events without emitting
    /// until `activate_after_baseline` runs AFTER the baseline RPC response is written (`D2`).
    PendingBaseline {
        baseline_seq: Option<u32>,
    },
    Active {
        last_source_seq: u32,
    },
}

struct SubState {
    subscription_id: String,
    domain: String,
    wire_method: String,
    hub: DomainWatchHub,
    scope: WatchScopeBinding,
    required_grant: DomainGrant,
    replaceable: bool,
    lifecycle: SubLifecycle,
    deferred_before_baseline: Vec<(u32, Value)>,
    contiguous_from: Option<u32>,
    pending_invalidation: Option<(&'static str, Option<u32>)>,
}

#[derive(Default)]
struct ConnectionWatchQueue {
    subs: BTreeMap<String, SubState>,
    frames: VecDeque<QueuedWatchFrame>,
    queued_bytes: usize,
}

/// Per-connection watch handle polled by `loopback.rs` and `gateway/session.rs`.
#[derive(Default, Clone)]
pub struct DomainWatchFeed(Rc<RefCell<ConnectionWatchQueue>>, Rc<Notify>);

/// Guard returned when reserving a pending watch slot before baseline read.
/// Automatically cleans up the pending slot if the baseline read fails or the future is cancelled!
pub struct PendingDomainWatch {
    feed: DomainWatchFeed,
    hub: DomainWatchHub,
    subscription_id: String,
    committed: bool,
}

impl PendingDomainWatch {
    pub fn subscription_id(&self) -> &str {
        &self.subscription_id
    }

    /// Binds the observed `baseline_seq` while keeping delivery gated until `activate_after_baseline`.
    pub fn bind_baseline_seq(&mut self, baseline_seq: u32) -> Result<()> {
        let mut q = self.feed.0.borrow_mut();
        let sub = q
            .subs
            .get_mut(&self.subscription_id)
            .ok_or_else(|| anyhow::anyhow!("RESYNC_REQUIRED"))?;
        ensure!(sub.pending_invalidation.is_none(), "RESYNC_REQUIRED");
        sub.lifecycle = SubLifecycle::PendingBaseline {
            baseline_seq: Some(baseline_seq),
        };
        self.committed = true;
        Ok(())
    }
}

impl Drop for PendingDomainWatch {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.hub.unsubscribe(&self.feed, &self.subscription_id);
        }
    }
}

#[derive(Clone, Debug)]
pub struct DequeuedDomainEvent {
    pub subscription_id: String,
    pub scope: WatchScopeBinding,
    pub required_grant: DomainGrant,
    pub invalidated: bool,
    pub event: Value,
}

impl DomainWatchFeed {
    pub fn new() -> Self {
        let notify = Rc::new(Notify::new());
        let queue = ConnectionWatchQueue {
            subs: BTreeMap::new(),
            frames: VecDeque::new(),
            queued_bytes: 0,
        };
        Self(Rc::new(RefCell::new(queue)), notify)
    }

    pub fn active_and_pending_count(&self) -> usize {
        self.0.borrow().subs.len()
    }

    pub fn queued_bytes(&self) -> usize {
        self.0.borrow().queued_bytes
    }

    /// Called immediately AFTER the baseline RPC response for `subscription_id` has been queued/sent
    /// to the connection socket, guaranteeing strict baseline-before-delta ordering (`D2`).
    pub fn activate_after_baseline(&self, subscription_id: &str) {
        let mut q = self.0.borrow_mut();
        let Some(sub) = q.subs.get_mut(subscription_id) else {
            return;
        };
        let SubLifecycle::PendingBaseline {
            baseline_seq: Some(seq),
        } = sub.lifecycle
        else {
            return;
        };
        // For a replaceable snapshot only the last contiguous run matters. A gap
        // covered by the baseline is harmless, one after it requires a resync.
        let mut last_source_seq = seq;
        if let Some(start) = sub.contiguous_from
            && start <= seq.saturating_add(1)
            && let Some((latest, _)) = sub.deferred_before_baseline.last()
        {
            last_source_seq = seq.max(latest.saturating_sub(1));
        }
        sub.lifecycle = SubLifecycle::Active { last_source_seq };
        let hub = sub.hub.clone();
        let mut notify = false;
        if let Some((reason, latest)) = sub.pending_invalidation.take() {
            notify = invalidate_sub_in_queue(&mut q, subscription_id, reason, latest);
        } else {
            for (source_seq, delta) in std::mem::take(&mut sub.deferred_before_baseline) {
                notify |= enqueue_for_active_sub(&mut q, subscription_id, source_seq, delta);
            }
        }
        if !q.subs.contains_key(subscription_id) {
            hub.remove_route(subscription_id);
        }
        if notify {
            self.1.notify_one();
        }
    }

    /// Waits until at least one domain watch frame is ready AND `can_flush_bytes(encoded_len)` permits
    /// flushing without violating Relay's `< 1 MiB` headroom reservation (`D2`).
    /// Note: invalidation frames always flush immediately using reserved control headroom!
    pub async fn next_deliverable(
        &self,
        mut can_flush_bytes: impl FnMut(usize) -> bool,
    ) -> DequeuedDomainEvent {
        loop {
            let maybe = {
                let mut q = self.0.borrow_mut();
                let pos = q
                    .frames
                    .iter()
                    .position(|f| f.invalidated || can_flush_bytes(f.encoded_len));
                pos.map(|idx| {
                    let frame = q.frames.remove(idx).unwrap();
                    q.queued_bytes = q.queued_bytes.saturating_sub(frame.encoded_len);
                    DequeuedDomainEvent {
                        subscription_id: frame.subscription_id,
                        scope: frame.scope,
                        required_grant: frame.required_grant,
                        invalidated: frame.invalidated,
                        event: frame.payload,
                    }
                })
            };
            if let Some(item) = maybe {
                return item;
            }
            self.1.notified().await;
        }
    }

    /// Non-blocking poll used by Relay headroom wakeup or unit tests.
    pub fn try_pop_deliverable(
        &self,
        mut can_flush_bytes: impl FnMut(usize) -> bool,
    ) -> Option<DequeuedDomainEvent> {
        let mut q = self.0.borrow_mut();
        let idx = q
            .frames
            .iter()
            .position(|f| f.invalidated || can_flush_bytes(f.encoded_len))?;
        let frame = q.frames.remove(idx)?;
        q.queued_bytes = q.queued_bytes.saturating_sub(frame.encoded_len);
        Some(DequeuedDomainEvent {
            subscription_id: frame.subscription_id,
            scope: frame.scope,
            required_grant: frame.required_grant,
            invalidated: frame.invalidated,
            event: frame.payload,
        })
    }

    pub fn notify_headroom_available(&self) {
        self.1.notify_one();
    }

    /// Tears down any active watches whose project `serviceGeneration` changed or grant was revoked,
    /// returning `domain.invalidated` frames to emit immediately on the connection (`D2`, `B1`).
    pub fn invalidate_where(
        &self,
        hub: &DomainWatchHub,
        mut check: impl FnMut(&WatchScopeBinding, DomainGrant) -> Option<&'static str>,
    ) -> Vec<Value> {
        let mut invalidated_events = Vec::new();
        let mut to_remove = Vec::new();
        {
            let mut q = self.0.borrow_mut();
            let ids: Vec<String> = q.subs.keys().cloned().collect();
            for sub_id in ids {
                let reason = {
                    let sub = &q.subs[&sub_id];
                    check(&sub.scope, sub.required_grant)
                };
                if let Some(reason) = reason {
                    match q.subs[&sub_id].lifecycle {
                        SubLifecycle::PendingBaseline { baseline_seq } => {
                            invalidate_sub_in_queue(&mut q, &sub_id, reason, baseline_seq);
                        }
                        SubLifecycle::Active { last_source_seq } => {
                            let sub = q.subs.remove(&sub_id).unwrap();
                            purge_frames_for_sub(&mut q, &sub_id);
                            invalidated_events.push(build_invalidated_payload(
                                &sub,
                                reason,
                                Some(last_source_seq),
                            ));
                        }
                    }
                    to_remove.push(sub_id);
                }
            }
        }
        for sub_id in to_remove {
            hub.remove_route(&sub_id);
        }
        invalidated_events
    }

    pub fn clear_all(&self, hub: &DomainWatchHub) {
        let ids: Vec<String> = {
            let mut q = self.0.borrow_mut();
            q.frames.clear();
            q.queued_bytes = 0;
            q.subs.keys().cloned().collect()
        };
        self.0.borrow_mut().subs.clear();
        for id in ids {
            hub.remove_route(&id);
        }
    }
}

fn purge_frames_for_sub(q: &mut ConnectionWatchQueue, sub_id: &str) {
    let mut removed_bytes = 0usize;
    q.frames.retain(|f| {
        if f.subscription_id == sub_id {
            removed_bytes = removed_bytes.saturating_add(f.encoded_len);
            false
        } else {
            true
        }
    });
    q.queued_bytes = q.queued_bytes.saturating_sub(removed_bytes);
}

fn build_invalidated_payload(
    sub: &SubState,
    reason: &'static str,
    latest_seq: Option<u32>,
) -> Value {
    let host_gen = match &sub.scope {
        WatchScopeBinding::Host { host_generation }
        | WatchScopeBinding::Project {
            host_generation, ..
        } => host_generation,
    };
    let mut val = json!({
        "event": "domain.invalidated",
        "subscriptionId": sub.subscription_id,
        "domain": sub.domain,
        "method": sub.wire_method,
        "hostGeneration": host_gen,
        "reason": reason,
    });
    if let Some(seq) = latest_seq {
        val["latestSeq"] = json!(seq);
    }
    val
}

fn build_delta_payload(sub: &SubState, seq: u32, delta: Value) -> Value {
    match &sub.scope {
        WatchScopeBinding::Host { host_generation } => json!({
            "event": "domain.event",
            "subscriptionId": sub.subscription_id,
            "domain": sub.domain,
            "method": sub.wire_method,
            "hostGeneration": host_generation,
            "seq": seq,
            "replaceable": sub.replaceable,
            "payload": delta,
        }),
        WatchScopeBinding::Project {
            host_generation,
            observed_service_generation,
            ..
        } => {
            let mut obj = json!({
                "event": "domain.event",
                "subscriptionId": sub.subscription_id,
                "domain": sub.domain,
                "method": sub.wire_method,
                "hostGeneration": host_generation,
                "seq": seq,
                "replaceable": sub.replaceable,
                "payload": delta,
            });
            if let Some(sgen) = observed_service_generation {
                obj["serviceGeneration"] = json!(sgen);
            }
            obj
        }
    }
}

fn invalidate_sub_in_queue(
    q: &mut ConnectionWatchQueue,
    sub_id: &str,
    reason: &'static str,
    latest_seq: Option<u32>,
) -> bool {
    // Before binding, fail the open RPC. Once bound, activation queues the
    // invalidation only after the baseline response has reached the writer.
    if let Some(sub) = q.subs.get_mut(sub_id)
        && matches!(sub.lifecycle, SubLifecycle::PendingBaseline { .. })
    {
        sub.pending_invalidation.get_or_insert((reason, latest_seq));
        sub.deferred_before_baseline.clear();
        return false;
    }
    let Some(sub) = q.subs.remove(sub_id) else {
        return false;
    };
    purge_frames_for_sub(q, sub_id);
    let payload = build_invalidated_payload(&sub, reason, latest_seq);
    let encoded_len = serde_json::to_vec(&payload).map_or(256, |b| b.len());
    q.queued_bytes = q.queued_bytes.saturating_add(encoded_len);
    q.frames.push_back(QueuedWatchFrame {
        subscription_id: sub.subscription_id,
        scope: sub.scope,
        required_grant: sub.required_grant,
        replaceable: false,
        invalidated: true,
        encoded_len,
        payload,
    });
    true
}

/// Enqueues or coalesces a post-baseline delta for an `Active` subscription.
/// Returns `true` if the connection notify should fire.
fn enqueue_for_active_sub(
    q: &mut ConnectionWatchQueue,
    sub_id: &str,
    source_seq: u32,
    delta: Value,
) -> bool {
    let (replaceable, event_payload, scope, required_grant) = {
        let Some(sub) = q.subs.get_mut(sub_id) else {
            return false;
        };
        let SubLifecycle::Active { last_source_seq } = &mut sub.lifecycle else {
            return false;
        };
        if source_seq <= *last_source_seq {
            return false;
        }
        let prev = *last_source_seq;
        // Only the delivery queue may coalesce full snapshots. A gap at the source is invalid.
        if source_seq != prev.saturating_add(1) {
            return invalidate_sub_in_queue(q, sub_id, "SEQ_GAP", Some(source_seq));
        }
        *last_source_seq = source_seq;
        (
            sub.replaceable,
            build_delta_payload(sub, source_seq, delta),
            sub.scope.clone(),
            sub.required_grant,
        )
    };

    let Ok(bytes) = serde_json::to_vec(&event_payload) else {
        return false;
    };
    let encoded_len = bytes.len();

    // Slow-reader replaceable-state coalescing (`D2`): replace existing unread replaceable frame in-place!
    if replaceable
        && let Some(existing) = q
            .frames
            .iter_mut()
            .find(|f| f.subscription_id == sub_id && !f.invalidated && f.replaceable)
    {
        let next_total = q
            .queued_bytes
            .saturating_sub(existing.encoded_len)
            .saturating_add(encoded_len);
        if next_total > MAX_DOMAIN_WATCH_QUEUED_BYTES {
            return invalidate_sub_in_queue(q, sub_id, "BACKPRESSURE_OVERFLOW", Some(source_seq));
        }
        q.queued_bytes = next_total;
        existing.encoded_len = encoded_len;
        existing.payload = event_payload;
        return true;
    }

    let existing_count = q
        .frames
        .iter()
        .filter(|f| f.subscription_id == sub_id && !f.invalidated)
        .count();
    if (!replaceable && existing_count >= MAX_NON_REPLACEABLE_DELTAS_PER_WATCH)
        || q.queued_bytes.saturating_add(encoded_len) > MAX_DOMAIN_WATCH_QUEUED_BYTES
    {
        return invalidate_sub_in_queue(q, sub_id, "BACKPRESSURE_OVERFLOW", Some(source_seq));
    }

    q.queued_bytes = q.queued_bytes.saturating_add(encoded_len);
    q.frames.push_back(QueuedWatchFrame {
        subscription_id: sub_id.to_owned(),
        scope,
        required_grant,
        replaceable,
        invalidated: false,
        encoded_len,
        payload: event_payload,
    });
    true
}

type WatchTarget = (
    String,
    Rc<RefCell<ConnectionWatchQueue>>,
    Option<Rc<Notify>>,
);

struct RouteEntry {
    topic_key: String,
    queue: Weak<RefCell<ConnectionWatchQueue>>,
    notify: Weak<Notify>,
}

#[derive(Default, Clone)]
pub struct DomainWatchHub(Rc<RefCell<BTreeMap<String, RouteEntry>>>);

impl DomainWatchHub {
    /// Reserves a watch slot on `feed` BEFORE reading the baseline snapshot so active+pending
    /// watches never exceed `MAX_DOMAIN_WATCHES_PER_CONNECTION` and no delta between snapshot read
    /// and response flush is ever lost or emitted ahead of the baseline (`D2`).
    pub fn reserve(
        &self,
        feed: &DomainWatchFeed,
        spec: &super::schema::DomainMethodSpec,
        topic_key: String,
        scope: WatchScopeBinding,
    ) -> Result<PendingDomainWatch> {
        self.prune_dead();
        {
            let q = feed.0.borrow();
            ensure!(
                q.subs.len() < MAX_DOMAIN_WATCHES_PER_CONNECTION,
                crate::wire::error(
                    "LIMIT_EXCEEDED",
                    "domain watch limit exceeded on this connection"
                )
            );
        }
        let subscription_id = uuid::Uuid::new_v4().to_string();
        {
            let mut q = feed.0.borrow_mut();
            q.subs.insert(
                subscription_id.clone(),
                SubState {
                    subscription_id: subscription_id.clone(),
                    domain: spec.domain.to_owned(),
                    wire_method: spec.wire_method.to_owned(),
                    hub: self.clone(),
                    scope,
                    required_grant: spec.required_grant,
                    replaceable: spec.watch_replaceable,
                    lifecycle: SubLifecycle::PendingBaseline { baseline_seq: None },
                    deferred_before_baseline: Vec::new(),
                    contiguous_from: None,
                    pending_invalidation: None,
                },
            );
        }
        self.0.borrow_mut().insert(
            subscription_id.clone(),
            RouteEntry {
                topic_key,
                queue: Rc::downgrade(&feed.0),
                notify: Rc::downgrade(&feed.1),
            },
        );
        Ok(PendingDomainWatch {
            feed: feed.clone(),
            hub: self.clone(),
            subscription_id,
            committed: false,
        })
    }

    pub fn unsubscribe(&self, feed: &DomainWatchFeed, subscription_id: &str) -> bool {
        self.prune_dead();
        let closed = {
            let mut q = feed.0.borrow_mut();
            if q.subs.remove(subscription_id).is_some() {
                purge_frames_for_sub(&mut q, subscription_id);
                true
            } else {
                false
            }
        };
        if closed {
            self.0.borrow_mut().remove(subscription_id);
        }
        closed
    }

    /// Publishes an event on `topic_key` with monotonic `source_seq`.
    pub fn publish(&self, topic_key: &str, source_seq: u32, delta: &Value) {
        self.prune_dead();
        let targets: Vec<WatchTarget> = self
            .0
            .borrow()
            .iter()
            .filter(|(_, route)| route.topic_key == topic_key)
            .filter_map(|(sub_id, route)| {
                let q = route.queue.upgrade()?;
                Some((sub_id.clone(), q, route.notify.upgrade()))
            })
            .collect();

        let mut invalidated_ids = Vec::new();
        for (sub_id, q_rc, notify_opt) in targets {
            let (should_notify, removed) = {
                let mut q = q_rc.borrow_mut();
                let Some(sub) = q.subs.get_mut(&sub_id) else {
                    continue;
                };
                match sub.lifecycle {
                    SubLifecycle::PendingBaseline { baseline_seq } => {
                        let buffered = &mut sub.deferred_before_baseline;
                        let previous = buffered.last().map(|(seq, _)| *seq).max(baseline_seq);
                        if previous.is_some_and(|seq| source_seq <= seq) {
                            continue;
                        }
                        if sub.replaceable {
                            if previous.is_none_or(|seq| source_seq != seq.saturating_add(1))
                                || buffered.is_empty()
                            {
                                sub.contiguous_from = Some(source_seq);
                            }
                            buffered.clear();
                            buffered.push((source_seq, delta.clone()));
                            (false, false)
                        } else if sub.deferred_before_baseline.len()
                            < MAX_NON_REPLACEABLE_DELTAS_PER_WATCH
                        {
                            sub.deferred_before_baseline
                                .push((source_seq, delta.clone()));
                            (false, false)
                        } else {
                            let woke = invalidate_sub_in_queue(
                                &mut q,
                                &sub_id,
                                "BACKPRESSURE_OVERFLOW",
                                Some(source_seq),
                            );
                            (woke, true)
                        }
                    }
                    SubLifecycle::Active { .. } => {
                        let woke =
                            enqueue_for_active_sub(&mut q, &sub_id, source_seq, delta.clone());
                        let gone = !q.subs.contains_key(&sub_id);
                        (woke, gone)
                    }
                }
            };
            if removed {
                invalidated_ids.push(sub_id);
            }
            if should_notify && let Some(n) = notify_opt {
                n.notify_one();
            }
        }
        if !invalidated_ids.is_empty() {
            let mut routes = self.0.borrow_mut();
            for id in invalidated_ids {
                routes.remove(&id);
            }
        }
    }

    /// Explicitly forces sequence-gap invalidation on `topic_key` (e.g. when an upstream producer
    /// dropped intermediate events and reports a sequence discontinuity, `D2`).
    pub fn invalidate_sequence_gap(&self, topic_key: &str, latest_seq: u32) {
        self.prune_dead();
        let targets: Vec<WatchTarget> = self
            .0
            .borrow()
            .iter()
            .filter(|(_, route)| route.topic_key == topic_key)
            .filter_map(|(sub_id, route)| {
                let q = route.queue.upgrade()?;
                Some((sub_id.clone(), q, route.notify.upgrade()))
            })
            .collect();
        let mut routes = self.0.borrow_mut();
        for (sub_id, q_rc, notify_opt) in targets {
            routes.remove(&sub_id);
            let woke = {
                let mut q = q_rc.borrow_mut();
                invalidate_sub_in_queue(&mut q, &sub_id, "SEQ_GAP", Some(latest_seq))
            };
            if woke && let Some(n) = notify_opt {
                n.notify_one();
            }
        }
    }

    pub(crate) fn has_topic(&self, topic: &str) -> bool {
        self.0
            .borrow()
            .values()
            .any(|r| r.topic_key == topic && r.queue.strong_count() > 0)
    }

    pub fn active_route_count(&self) -> usize {
        self.prune_dead();
        self.0.borrow().len()
    }

    fn remove_route(&self, sub_id: &str) {
        self.0.borrow_mut().remove(sub_id);
    }

    fn prune_dead(&self) {
        self.0
            .borrow_mut()
            .retain(|_, route| route.queue.strong_count() > 0);
    }
}
