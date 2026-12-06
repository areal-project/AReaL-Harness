//! 网络重试策略；环境变量由 Config 解析，Engine 只接收显式配置。

use crate::model;
use std::time::Duration;
use tokio::time::Instant;

pub(crate) struct ResponseDeadline {
    first_event: Option<Instant>,
    stream_idle_timeout: Duration,
}

impl ResponseDeadline {
    pub(crate) fn new(request_timeout: Duration, stream_idle_timeout: Duration) -> Self {
        Self {
            first_event: Some(Instant::now() + request_timeout),
            stream_idle_timeout,
        }
    }

    pub(crate) fn deadline(&self) -> Instant {
        self.first_event
            .unwrap_or_else(|| Instant::now() + self.stream_idle_timeout)
    }

    pub(crate) fn has_progress(&self) -> bool {
        self.first_event.is_none()
    }

    pub(crate) fn observe_event(&mut self) {
        self.first_event = None;
    }

    pub(crate) fn idle_error(&self, purpose: &str) -> anyhow::Error {
        let phase = if self.first_event.is_some() {
            "request"
        } else {
            "stream"
        };
        idle_error(&format!("{purpose} {phase}"))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RetryDecision {
    Backoff(Duration),
    RepeatedEmptyStream,
    BoundedLimit,
    NoRetry,
}

#[derive(Default)]
pub(crate) struct RetryState {
    last_empty: Option<model::StreamRetryKey>,
    consecutive: usize,
}

impl RetryState {
    pub(crate) fn decide(
        &mut self,
        disabled: bool,
        mode: areal_config::NetworkRetryMode,
        error: &anyhow::Error,
        retries: usize,
        progressed: bool,
    ) -> RetryDecision {
        if !model::is_network_error(error) || disabled {
            self.last_empty = None;
            return RetryDecision::NoRetry;
        }
        let overload = model::is_overload_stream_error(error);
        if !progressed && let Some((key, interrupted)) = model::stream_retry_key(error) {
            if interrupted || self.last_empty.as_ref() != Some(&key) {
                self.consecutive = 0;
            }
            self.last_empty = Some(key);
            self.consecutive += 1;
            // 显式过载/限流背压比未知空流更可能是短暂拥塞，给予更长退避窗口（5 次重试）同时保留有界上限。
            let limit = if overload { 6 } else { 3 };
            if self.consecutive >= limit {
                return RetryDecision::RepeatedEmptyStream;
            }
        } else {
            self.last_empty = None;
        }
        if mode == areal_config::NetworkRetryMode::Bounded && retries >= 5 {
            return RetryDecision::BoundedLimit;
        }
        let delay_ms = if overload {
            (2_000u64 << retries.min(4)).min(30_000)
        } else {
            (250u64 << retries.min(7)).min(30_000)
        };
        RetryDecision::Backoff(Duration::from_millis(delay_ms))
    }
}

pub(crate) fn idle_error(phase: &str) -> anyhow::Error {
    anyhow::Error::new(model::ModelFailure::ResponseTimeout)
        .context(format!("{phase} idle timeout"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn first_event_deadline_is_fixed_and_activity_starts_a_new_idle_window() {
        let start = Instant::now();
        let mut response = ResponseDeadline::new(Duration::from_secs(5), Duration::from_secs(2));
        let first = tokio::time::sleep_until(response.deadline());
        tokio::pin!(first);
        assert!(futures_util::poll!(&mut first).is_pending());
        tokio::time::advance(Duration::from_secs(4)).await;
        assert_eq!(response.deadline(), start + Duration::from_secs(5));
        assert!(futures_util::poll!(&mut first).is_pending());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut first).is_ready());
        assert!(response.idle_error("model").to_string().contains("request"));

        response.observe_event();
        let idle = tokio::time::sleep_until(response.deadline());
        tokio::pin!(idle);
        assert!(futures_util::poll!(&mut idle).is_pending());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut idle).is_pending());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut idle).is_ready());
        assert!(response.idle_error("model").to_string().contains("stream"));
    }

    #[test]
    fn arbitrarily_many_network_retries_have_a_bounded_backoff() {
        let error = model::ModelFailure::Transport.into();
        assert_eq!(
            RetryState::default().decide(
                false,
                areal_config::NetworkRetryMode::Persistent,
                &error,
                usize::MAX,
                false
            ),
            RetryDecision::Backoff(Duration::from_secs(30))
        );
        assert_eq!(
            RetryState::default().decide(
                true,
                areal_config::NetworkRetryMode::Persistent,
                &error,
                usize::MAX,
                false
            ),
            RetryDecision::NoRetry
        );
    }

    #[test]
    fn bounded_mode_recovers_transient_errors_and_stops_at_the_limit() {
        use areal_config::NetworkRetryMode::Bounded;
        let error = model::ModelFailure::Transport.into();
        assert_eq!(
            RetryState::default().decide(false, Bounded, &error, 0, false),
            RetryDecision::Backoff(Duration::from_millis(250))
        );
        assert_eq!(
            RetryState::default().decide(false, Bounded, &error, 4, false),
            RetryDecision::Backoff(Duration::from_secs(4))
        );
        assert_eq!(
            RetryState::default().decide(false, Bounded, &error, 5, false),
            RetryDecision::BoundedLimit
        );
        assert_eq!(
            RetryState::default().decide(true, Bounded, &error, 0, false),
            RetryDecision::NoRetry
        );
    }
}
