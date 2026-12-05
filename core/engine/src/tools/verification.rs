use super::*;

pub(super) async fn attach(client: &Client, scope: &str, receipt: &str, result: &mut Value) {
    result["verification"] =
        json!({"receiptPath":receipt,"status":"pending","correctness":"not certified"});
    if result["state"] != "exited" {
        return;
    }
    match client
        .filesystem(rt::FileRequest {
            operation_id: client.operation_id(),
            scope_id: scope.into(),
            command: rt::FileCommand::Read {
                path: receipt.into(),
                offset: 0,
                max_bytes: rt::MAX_FILE_CHUNK,
            },
        })
        .await
    {
        Ok(reply) => {
            let parsed = reply["dataBase64"]
                .as_str()
                .filter(|s| s.len() <= rt::MAX_FILE_CHUNK.div_ceil(3) * 4)
                .and_then(|s| STANDARD.decode(s).ok())
                .filter(|bytes| bytes.len() <= rt::MAX_FILE_CHUNK)
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
            if let Some(mut value) =
                parsed.filter(|v| v["schema"] == "areal.verification.v1" && reply["eof"] == true)
            {
                // helper 的 stdout 只有收据位置；尾部才包含测试结论和错误，不能删除。
                value.as_object_mut().unwrap().remove("argv");
                value["status"] = json!("complete");
                result["verification"] = value;
            } else {
                result["verification"]["status"] = json!("unavailable");
                result["verification"]["error"] =
                    json!("receipt malformed or too large; inspect the saved log");
            }
        }
        Err(error) => {
            result["verification"]["status"] = json!("unavailable");
            result["verification"]["error"] = json!(error.code);
        }
    }
}
