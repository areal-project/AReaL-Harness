//! 模型恢复策略；环境变量由 Config 解析，Engine 只接收显式配置。

use crate::model;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Default)]
pub(crate) struct RetryCounters {
    pub(crate) network: usize,
    pub(crate) unclassified: usize,
}

impl RetryCounters {
    pub(crate) fn count(&self, error: &anyhow::Error) -> usize {
        if model::is_unclassified_stream_error(error) {
            self.unclassified
        } else {
            self.network
        }
    }

    pub(crate) fn record(&mut self, error: &anyhow::Error) -> usize {
        let counter = if model::is_unclassified_stream_error(error) {
            &mut self.unclassified
        } else {
            &mut self.network
        };
        *counter = counter.saturating_add(1);
        *counter
    }

    pub(crate) fn clear(&mut self) {
        self.network = 0;
        self.unclassified = 0;
    }
}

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

pub(crate) fn exhausted(
    mode: areal_config::NetworkRetryMode,
    error: &anyhow::Error,
    retries: usize,
) -> bool {
    if model::is_unclassified_stream_error(error) {
        // 无法分类不代表瞬态；即使持续网络恢复开启，也只有限试探。
        retries >= 3
    } else {
        mode == areal_config::NetworkRetryMode::Bounded
            && retries >= 5
            && model::is_network_error(error)
    }
}

pub(crate) fn retry_kind(error: &anyhow::Error) -> &'static str {
    if model::is_unclassified_stream_error(error) {
        "providerStream"
    } else {
        "network"
    }
}

pub(crate) fn exhausted_message(error: &anyhow::Error) -> &'static str {
    if model::is_unclassified_stream_error(error) {
        "bounded Core unclassified provider stream recovery exhausted after 3 retries"
    } else {
        "bounded Core network recovery exhausted after 5 retries"
    }
}

pub(crate) fn retry_delay(
    disabled: bool,
    mode: areal_config::NetworkRetryMode,
    error: &anyhow::Error,
    retries: usize,
) -> Option<Duration> {
    let unclassified = model::is_unclassified_stream_error(error);
    if disabled
        || (!model::is_network_error(error) && !unclassified)
        || exhausted(mode, error, retries)
    {
        return None;
    }
    if unclassified {
        // 调用方为未分类错误单独计数；既有网络恢复不能提前耗尽这三次额度。
        return Some(Duration::from_secs(1u64 << retries.min(2)));
    }
    // 有限模式计入当前请求的恢复次数；持续模式只限制退避，保留既有行为。
    Some(Duration::from_millis(
        (250u64 << retries.min(7)).min(30_000),
    ))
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
            retry_delay(
                false,
                areal_config::NetworkRetryMode::Persistent,
                &error,
                usize::MAX
            ),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            retry_delay(
                true,
                areal_config::NetworkRetryMode::Persistent,
                &error,
                usize::MAX
            ),
            None
        );
    }

    #[test]
    fn bounded_mode_recovers_transient_errors_and_stops_at_the_limit() {
        use areal_config::NetworkRetryMode::Bounded;
        let error = model::ModelFailure::Transport.into();
        assert_eq!(
            retry_delay(false, Bounded, &error, 0),
            Some(Duration::from_millis(250))
        );
        assert_eq!(
            retry_delay(false, Bounded, &error, 4),
            Some(Duration::from_secs(4))
        );
        assert_eq!(retry_delay(false, Bounded, &error, 5), None);
        assert_eq!(retry_delay(true, Bounded, &error, 0), None);
    }
}
