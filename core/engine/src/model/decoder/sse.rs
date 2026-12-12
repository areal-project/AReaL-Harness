use super::{MAX_SSE_BYTES, ProviderProtocolError, Result, bail};

#[derive(Debug)]
pub(super) struct SseFrame {
    pub(super) event: Option<String>,
    pub(super) data: String,
}

#[derive(Default)]
pub(super) struct SseFrames {
    bytes: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    data_bytes: usize,
}

impl SseFrames {
    pub(super) fn has_partial(&self) -> bool {
        !self.bytes.is_empty() || !self.data.is_empty() || self.event.is_some()
    }

    pub(super) fn feed(&mut self, bytes: &[u8]) -> Result<Vec<SseFrame>> {
        self.bytes.extend_from_slice(bytes);
        if self.bytes.len() > MAX_SSE_BYTES {
            bail!("model SSE frame exceeds 24 MiB");
        }
        let mut output = Vec::new();
        while let Some(end) = self.bytes.iter().position(|b| *b == b'\n') {
            let line: Vec<_> = self.bytes.drain(..=end).collect();
            let line = std::str::from_utf8(&line)
                .map_err(|_| {
                    anyhow::Error::new(ProviderProtocolError {
                        message: "invalid SSE UTF-8",
                        reason: "invalid_sse_utf8",
                    })
                })?
                .trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                let event = self.event.take();
                if !self.data.is_empty() {
                    output.push(SseFrame {
                        event,
                        data: self.data.join("\n"),
                    });
                    self.data.clear();
                    self.data_bytes = 0;
                }
            } else if let Some(ev) = line.strip_prefix("event:") {
                let ev = ev.strip_prefix(' ').unwrap_or(ev).trim();
                if ev.len() <= 256 {
                    self.event = (!ev.is_empty()).then(|| ev.to_owned());
                }
            } else if let Some(data) = line.strip_prefix("data:") {
                let data = data.strip_prefix(' ').unwrap_or(data);
                self.data_bytes = self.data_bytes.saturating_add(data.len() + 1);
                if self.data_bytes > MAX_SSE_BYTES {
                    bail!("model SSE event exceeds 24 MiB");
                }
                self.data.push(data.to_owned());
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_data_lines_cannot_bypass_the_event_budget() {
        let mut frames = SseFrames {
            data_bytes: MAX_SSE_BYTES,
            ..Default::default()
        };
        assert!(
            frames
                .feed(b"data:\n")
                .unwrap_err()
                .to_string()
                .contains("exceeds 24 MiB")
        );
    }
}
