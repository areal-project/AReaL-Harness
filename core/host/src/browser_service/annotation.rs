use super::*;
pub(super) static FEATURE: Feature = Feature {
    enabled: false,
    validate: |_| anyhow::bail!("CAPABILITY_UNAVAILABLE"),
    handle: |_, _, _, _| Box::pin(async { anyhow::bail!("CAPABILITY_UNAVAILABLE") }),
    event: |_| None,
};
