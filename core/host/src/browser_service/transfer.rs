use super::*;

pub(super) static FEATURE: Feature = Feature {
    enabled: true,
    validate: |params| {
        // 通用网关已验证闭合参数、UUID、URL 和计数器。
        ensure!(
            matches!(
                params["op"].as_str(),
                Some(
                    "allowNextDownload"
                        | "cancelFileHandoff"
                        | "cancelDownload"
                        | "fileHandoff"
                        | "authorizeFrameOrigin"
                        | "reloadFrameOrigin"
                        | "revokeFrameOrigin"
                        | "openDocument"
                )
            ),
            "INVALID_PARAMS"
        );
        Ok(())
    },
    handle: |_, page, params, result| {
        Box::pin(async move {
            ensure!(
                page.snapshot()["fence"] == params["fence"],
                "STALE_GENERATION"
            );
            receipt(params, result)
        })
    },
    event: |_| None,
};

fn receipt(params: &Value, result: &Value) -> Result<Value> {
    ensure!(
        result["confirmed"] == true
            && result["op"] == params["op"]
            && result["fence"] == params["fence"],
        "PROVIDER_LOST"
    );
    if result["rejected"] == true {
        return Ok(json!({"error":{"code":"FORBIDDEN"}}));
    }
    // 只投影协议声明的标识，不将路径、私有头或文档内容带入持久回执。
    let mut value = json!({"method":"browser.transfer.command","op":params["op"]});
    let key = match params["op"].as_str() {
        Some("allowNextDownload") => "intentId",
        Some("fileHandoff") => "downloadId",
        _ => return Ok(value),
    };
    validate_uuid(&result[key])?;
    value[key] = result[key].clone();
    Ok(value)
}

impl Page {
    pub(super) async fn resolve_document(
        &self,
        host: &Host,
        document_ref: &str,
        scope: &str,
    ) -> Result<std::path::PathBuf> {
        let grant = self.authorized(
            host,
            &permissions("browser.transfer.command", "openDocument", false),
        )?;
        let state = self.snapshot();
        document_path(
            &grant,
            &state["fence"]["page"]["target"],
            document_ref,
            scope,
        )
    }
}

// 引用只能索引原主体的私有授权。路径不来自请求，也不进入回执。
fn document_path(
    grant: &Value,
    target: &Value,
    reference: &str,
    scope: &str,
) -> Result<std::path::PathBuf> {
    let entry = &grant["documents"][reference];
    ensure!(
        entry["target"] == *target
            && entry["scope"] == scope
            && matches!(scope, "workspaceDirectory" | "exactHtml"),
        "FORBIDDEN"
    );
    let path = std::path::PathBuf::from(entry["path"].as_str().context("FORBIDDEN")?);
    ensure!(
        path.is_absolute()
            && path.canonicalize().ok().as_ref() == Some(&path)
            && path
                .extension()
                .and_then(|x| x.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("html")
                    || extension.eq_ignore_ascii_case("htm")),
        "FORBIDDEN"
    );
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_transfer_receipts_are_scoped_and_redacted() {
        for (op, key) in [
            ("allowNextDownload", "intentId"),
            ("fileHandoff", "downloadId"),
        ] {
            let params = json!({"op":op,"fence":{"controlEpoch":1}});
            let mut result =
                json!({"confirmed":true,"op":op,"fence":params["fence"],"path":"private"});
            assert!(receipt(&params, &result).is_err());
            result[key] = json!(Uuid::new_v4());
            let ack = receipt(&params, &result).unwrap();
            assert_eq!(ack[key], result[key]);
            assert!(ack.get("path").is_none());
            result["fence"]["controlEpoch"] = json!(2);
            assert!(receipt(&params, &result).is_err());
        }
    }

    #[test]
    fn browser_transfer_document_requires_original_scope_and_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("entry.html");
        std::fs::write(&path, b"entry").unwrap();
        let target = json!({"projectId":"p","threadId":"t","serviceGeneration":"s"});
        let reference = uuid();
        let grant = json!({"documents":{(reference.clone()):{"path":path,"scope":"exactHtml","target":target}}});
        assert_eq!(
            document_path(&grant, &target, &reference, "exactHtml").unwrap(),
            path
        );
        assert!(document_path(&grant, &target, &reference, "workspaceDirectory").is_err());
        assert!(document_path(&grant, &target, &uuid(), "exactHtml").is_err());
        for key in ["projectId", "threadId", "serviceGeneration"] {
            let mut other = target.clone();
            other[key] = json!("changed");
            assert!(document_path(&grant, &other, &reference, "exactHtml").is_err());
        }
    }
}
