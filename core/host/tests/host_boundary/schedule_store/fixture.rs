use super::{Change, ScheduleStore, Scope};
use anyhow::Result;
use areal_protocol::{
    schedules::ScheduleV2,
    tasks::{self, Misfire, Overlap, ScheduleRule},
};

pub(super) fn scope() -> Scope<'static> {
    Scope {
        principal: "alice",
        project: "project",
        source: "local",
        registration: "reg",
        source_thread: None,
    }
}
fn plan() -> ScheduleV2 {
    tasks::ScheduleV2 {
        version: 1,
        rule: ScheduleRule::Interval {
            anchor_at: 10,
            interval_seconds: 10,
        },
        misfire: Misfire::Coalesce,
        overlap: Overlap::Skip,
    }
    .into()
}
pub(super) fn create() -> Change<'static> {
    Change::Create {
        model: None,
        title: "title",
        objective: "objective",
        schedule: &PLAN,
        thread: Some("thread"),
    }
}
pub(super) static PLAN: std::sync::LazyLock<ScheduleV2> = std::sync::LazyLock::new(plan);
pub(super) fn setup() -> Result<(tempfile::TempDir, ScheduleStore)> {
    let dir = tempfile::tempdir()?;
    let mut s = ScheduleStore::open(&dir.path().join("host"), "a".into())?;
    s.write(&scope(), "t", "r", 0, create(), 10000)?;
    Ok((dir, s))
}
