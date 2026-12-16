use super::*;

pub(super) static FEATURE: Feature = Feature {
    enabled: true,
    validate,
    handle: |host, page, params, result| Box::pin(handle(host, page, params, result)),
    event: |_| None,
};

fn validate(params: &Value) -> Result<()> {
    if let Some(revision) = params.get("revision") {
        ensure!(
            revision.as_u64().is_some_and(|v| (1..=61).contains(&v)),
            "INVALID_PARAMS"
        );
    }
    if params["op"] == "applyStyleTrial" {
        let value = params["value"].as_str().context("INVALID_PARAMS")?;
        ensure!(!value.is_empty() && value.len() <= 500, "INVALID_PARAMS");
        if params["property"] != "text" {
            ensure!(
                !value.contains([';', '{', '}', '\\', ':', '@'])
                    && !value.to_ascii_lowercase().contains("url("),
                "INVALID_PARAMS"
            );
        }
    }
    Ok(())
}

fn query(params: &Value, result: &Value) -> Result<Value> {
    let steps = result["steps"].as_u64().context("PROVIDER_LOST")?;
    let cursor = result["cursor"].as_u64().context("PROVIDER_LOST")?;
    let stale = result["stale"].as_bool().context("PROVIDER_LOST")?;
    ensure!(
        cursor <= steps
            && steps <= 20
            && result["trialId"] == params["trialId"]
            && result["revision"]
                .as_u64()
                .is_some_and(|v| (steps + 1..=61).contains(&v)),
        "PROVIDER_LOST"
    );
    Ok(
        json!({"op":"styleTrialState","fence":params["fence"],"trialId":params["trialId"],
        "revision":result["revision"],"steps":steps,"cursor":cursor,
        "canUndo":!stale && cursor>0,"canRedo":!stale && cursor<steps,"stale":stale}),
    )
}

async fn handle(host: &Host, page: &Page, params: &Value, result: &Value) -> Result<Value> {
    let op = id(&params["op"])?;
    ensure!(
        result["confirmed"] == true && result["rejected"] != true,
        "STALE_GENERATION"
    );
    if op == "styleTrialState" {
        ensure!(page.snapshot()["owner"] == "human", "FORBIDDEN");
        return query(params, result);
    }
    let mut extra = json!({"method":"browser.annotation.command","op":op});
    match op {
        "endRegion" | "beginStyleTrial" => {
            let matches = page
                .capture
                .borrow()
                .as_ref()
                .is_some_and(|c| c["captureId"] == params["captureId"]);
            ensure!(matches, "STALE_GENERATION");
            if op == "beginStyleTrial" {
                ensure!(
                    result["revision"] == 1
                        && page
                            .selection
                            .borrow()
                            .as_ref()
                            .is_some_and(|s| s["selectionId"] == params["selectionId"]),
                    "STALE_GENERATION"
                );
                extra["trialId"] = json!(validate_uuid(&result["trialId"])?);
                extra["revision"] = json!(1);
            }
            page.capture.take();
            page.selection.take();
        }
        "applyStyleTrial" | "undoStyleTrial" | "redoStyleTrial" => {
            ensure!(
                params["trialId"] == result["trialId"]
                    && result["revision"]
                        == params["revision"].as_u64().context("INVALID_PARAMS")? + 1
                    && result["revision"].as_u64().is_some_and(|v| v <= 61),
                "PROVIDER_LOST"
            );
            extra["trialId"] = params["trialId"].clone();
            extra["revision"] = result["revision"].clone();
        }
        "captureStyleTrialAfter" => {
            let required = request_permissions("browser.annotation.command", params);
            page.authorized(host, &required)?;
            // 复用原线程上传路径，但试改截图不是新选区，不能覆盖单独冻结的底图。
            let capture = page.capture.borrow().clone();
            let selection = page.selection.borrow().clone();
            let media = page.media(host, "browser.capture", params, result).await?;
            ensure!(
                page.snapshot()["fence"] == params["fence"],
                "STALE_GENERATION"
            );
            page.authorized(host, &required)?;
            page.capture.replace(capture);
            page.selection.replace(selection);
            extra
                .as_object_mut()
                .unwrap()
                .extend(media.as_object().context("PROVIDER_LOST")?.clone());
        }
        "clearStyleTrial" => {}
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    Ok(extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_annotation_query_bounds_and_stale() {
        let params = json!({"trialId":uuid(),"fence":{}});
        let mut result = json!({"steps":20,"cursor":1,"revision":61,"trialId":params["trialId"],"stale":false,"bytes":"private"});
        let state = query(&params, &result).unwrap();
        assert_eq!(state["canUndo"], true);
        assert_eq!(state["canRedo"], true);
        assert!(state.get("bytes").is_none());
        result["stale"] = json!(true);
        assert_eq!(query(&params, &result).unwrap()["canUndo"], false);
        for (key, value) in [("steps", 21), ("revision", 62), ("cursor", 21)] {
            let mut invalid = result.clone();
            invalid[key] = json!(value);
            assert!(query(&params, &invalid).is_err());
        }
    }
}
