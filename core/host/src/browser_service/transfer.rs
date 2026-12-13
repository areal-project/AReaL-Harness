use super::*;
pub(super) static FEATURE: Feature = Feature {
    enabled: false,
    validate: |_| anyhow::bail!("CAPABILITY_UNAVAILABLE"),
    handle: |_, _, _, _| Box::pin(async { anyhow::bail!("CAPABILITY_UNAVAILABLE") }),
    event: |_| None,
};

impl Page {
    // 只有项目、线程内的可信引用解析器能提供路径。未启用时拒绝解析。
    pub(super) async fn resolve_document(
        &self,
        _host: &Host,
        _document_ref: &str,
        _scope: &str,
    ) -> Result<std::path::PathBuf> {
        anyhow::bail!("CAPABILITY_UNAVAILABLE")
    }
}
