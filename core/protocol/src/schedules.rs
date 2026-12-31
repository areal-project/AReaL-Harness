//! Host schedules and Agent intents extend the frozen task wire format.
//! The wrapper keeps the original JSON shape and the two rule sets disjoint.
use crate::tasks::{self, ScheduleDefinition};
use serde::{Deserialize, Serialize};

pub type ScheduleV2 = ScheduleDefinition<Rule<tasks::ScheduleRule>>;
pub type ScheduleIntent = ScheduleDefinition<Rule<tasks::ScheduleIntentRule>>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schedule-schema", derive(schemars::JsonSchema))]
#[serde(untagged)]
pub enum Rule<R> {
    Legacy(R),
    Timed(TimedRule),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schedule-schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimedRule {
    Interval {
        anchor_at: i64,
        interval_seconds: u64,
        active_window: ActiveWindow,
    },
    Cron {
        expr: String,
        time_zone: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_window: Option<ActiveWindow>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schedule-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActiveWindow {
    pub time_zone: String,
    pub start_local_time: String,
    pub end_local_time: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekdays: Option<Vec<u8>>,
}

impl From<tasks::ScheduleV2> for ScheduleV2 {
    fn from(value: tasks::ScheduleV2) -> Self {
        Self {
            version: value.version,
            rule: Rule::Legacy(value.rule),
            misfire: value.misfire,
            overlap: value.overlap,
        }
    }
}

impl TryFrom<ScheduleV2> for tasks::ScheduleV2 {
    type Error = &'static str;

    fn try_from(value: ScheduleV2) -> Result<Self, Self::Error> {
        let Rule::Legacy(rule) = value.rule else {
            return Err("schedule requires a V2 client");
        };
        Ok(Self {
            version: value.version,
            rule,
            misfire: value.misfire,
            overlap: value.overlap,
        })
    }
}
