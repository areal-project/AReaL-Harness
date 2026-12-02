//! 会话累计用量只依赖每个本地 Turn 的最新元数据，与 Item 大小和 Fork 来源无关。
use super::*;
use areal_protocol::{ModelUsage, context::GenerationStats};

#[derive(Deserialize)]
struct TurnUsage {
    id: String,
    usage: Option<ModelUsage>,
    generation: Option<GenerationStats>,
}

impl Store {
    pub(crate) async fn fold_own_turn_usage<T: Default + Send + 'static>(
        &self,
        thread: &Thread,
        add: fn(&mut T, Option<&ModelUsage>, Option<&GenerationStats>),
    ) -> Result<T> {
        let mut total = T::default();
        for turn in &thread.turns {
            add(&mut total, turn.usage.as_ref(), turn.generation.as_ref());
        }
        let Some(head) = thread.history_archive.clone() else {
            return Ok(total);
        };
        let root = self.root.clone();
        let mut newer = thread.turns.first().map(|turn| turn.id.clone());
        let permit = self.fork_reads.clone().acquire_owned().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut cursor = Some(head);
            while let Some(reference) = cursor {
                let page: Segment<TurnUsage> = read_segment_as(&root, &reference.head)?;
                check_previous(&reference, page.previous.as_ref())?;
                cursor = page.previous;
                for turn in page.turns.into_iter().rev() {
                    // 同一 Turn 的拆段连续，merge_turns 只保留最新切片的回执，包括显式未知。
                    if newer.as_deref() != Some(turn.id.as_str()) {
                        add(&mut total, turn.usage.as_ref(), turn.generation.as_ref());
                        newer = Some(turn.id);
                    }
                }
            }
            Ok(total)
        })
        .await?
    }
}
