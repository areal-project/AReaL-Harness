use super::*;
pub(super) static FEATURE: Feature = Feature {
    enabled: false,
    validate: |_| anyhow::bail!("CAPABILITY_UNAVAILABLE"),
    handle: |_, _, _, _| Box::pin(async { anyhow::bail!("CAPABILITY_UNAVAILABLE") }),
    event: |_| None,
};

impl BrowserService {
    pub async fn profile_request(
        &self,
        _host: &Host,
        request: &Value,
        target: &Value,
        authorize: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        authorize()?;
        if request["params"]["op"] == "status" {
            let profile = self.profile(id(&target["workspaceId"])?);
            return Ok(
                json!({"op":"status","target":target,"profileGeneration":profile.generation.get(),"busy":profile.exclusive.try_lock().is_err()}),
            );
        }
        anyhow::bail!("CAPABILITY_UNAVAILABLE")
    }
}
