use super::*;
mod nsh;
use router::NativePage;
use tokio::sync::mpsc;

pub(in crate::server::browser_service) fn target(raw: &str) -> Result<url::Url> {
    let url = url::Url::parse(raw)?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none(),
        "INVALID_PARAMS"
    );
    Ok(url)
}

fn success(content: Value) -> Value {
    json!({"success":true,"contentItems":[{"type":"inputText","text":content.to_string()}]})
}

// 交给反向通道之后即可能已派发。取消 future、双断连和迟到回执都必须撤销旧计划。
struct Flight<'a>(&'a NativePage);
impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if self.0.inflight.take().is_some() {
            self.0.revoke();
        }
    }
}

impl NativePage {
    pub fn unknown(&self) -> Value {
        self.revoke();
        json!({"success":false,"contentItems":[],"structuredContent":{"code":"outcome_unknown","dispatch":"unknown"}})
    }

    fn validate(&self, op: &str, p: &Value) -> Result<()> {
        if op == "describe" {
            return Ok(());
        }
        ensure!(p["pageId"] == self.page, "FORBIDDEN");
        match op {
            "navigate" => {
                target(p["url"].as_str().context("INVALID_PARAMS")?)?;
            }
            "observe" => ensure!(
                self.capture
                    && p["budget"]["textBytes"]
                        .as_u64()
                        .is_some_and(|v| (1..=65536).contains(&v)),
                "FORBIDDEN"
            ),
            "capture" => ensure!(self.capture && p["scope"] == "viewport", "FORBIDDEN"),
            "act" => {
                let snapshot = self.snapshot.borrow();
                let snapshot = snapshot.as_ref().context("STALE_GENERATION")?;
                let action = &p["action"];
                ensure!(
                    p["snapshotId"] == snapshot["snapshotId"]
                        && snapshot["nodes"]
                            .as_array()
                            .is_some_and(|nodes| nodes.iter().any(|n| n["ref"] == action["ref"]
                                && (action["kind"] == "click"
                                    || (action["kind"] == "fill"
                                        && n["role"] == "textbox"
                                        && action["value"]
                                            .as_str()
                                            .is_some_and(|v| v.len() <= 4096))))),
                    "STALE_GENERATION"
                );
            }
            _ => anyhow::bail!("INVALID_PARAMS"),
        }
        Ok(())
    }

    pub async fn tool(
        &self,
        host: &Host,
        generation: &str,
        lease: &str,
        method: &str,
        params: &Value,
        current: impl Fn() -> bool,
    ) -> Result<Value> {
        let router::Transport::V1(events) = &self.transport else {
            return self
                .nsh_tool(host, generation, lease, method, params, current)
                .await;
        };
        ensure!(
            self.alive()
                && self.lease.borrow().as_deref() == Some(lease)
                && self.inflight.borrow().is_none(),
            "STALE_EPOCH"
        );
        let args = &params["arguments"];
        let op = id(&args["operation"])?;
        let p = &args["parameters"];
        self.validate(op, p)?;
        let fence = json!({"projectId":self.project,"serviceGeneration":generation,"threadId":id(&params["threadId"])?,"viewGen":self.generation,"pageId":self.page,"controlEpoch":self.epoch.get(),"documentGeneration":self.document.get()});
        let mut original = params.clone();
        let approval = original
            .as_object_mut()
            .context("INVALID_PARAMS")?
            .remove("browserApproval");
        let digest = |plan: &Value| {
            areal_local_service::storage::digest(
                json!([original, plan, fence, lease, self.connection])
                    .to_string()
                    .as_bytes(),
            )
        };
        if method == "areal/browser/prepare" {
            ensure!(approval.is_none(), "FORBIDDEN");
            let mut plan = json!({"preparedActionId":uuid(),"pageId":self.page,"operation":op,"origin":*self.origin.borrow(),"fingerprint":digest(&Value::Null),"browserHostId":host.identity.host_id,"hostGeneration":params["hostGeneration"],"pageGeneration":self.generation,"controlEpoch":self.epoch.get(),"documentGeneration":self.document.get(),"parameters":p});
            if op == "navigate" {
                plan["targetUrl"] = p["url"].clone();
            }
            if op == "act" {
                plan["action"] = p["action"].clone();
            }
            self.plan.replace(Some(digest(&plan)));
            return Ok(plan);
        }
        if op != "describe" || approval.is_some() {
            let plan = &approval.context("FORBIDDEN")?["plan"];
            ensure!(self.plan.take() == Some(digest(plan)), "STALE_EPOCH");
        }
        if op == "describe" {
            return Ok(success(
                json!({"pageId":self.page,"origin":*self.origin.borrow(),"operations":["navigate","observe","act","capture"]}),
            ));
        }
        let exec = uuid();
        let mut input = json!({"execId":exec,"callId":id(&params["callId"])?,"op":op,"oldFence":fence,"parameters":p});
        if op == "navigate" {
            input["navigationId"] = json!(uuid());
            input["allowedTarget"] =
                json!(target(p["url"].as_str().context("INVALID_PARAMS")?)?.as_str());
        }
        let (tx, mut rx) = mpsc::channel(2);
        let event = json!({"version":1,"method":"browser.native.exec","params":input});
        ensure!(
            event.to_string().len() < crate::wire::MAX_FRAME && current(),
            "STALE_GENERATION"
        );
        events
            .try_send(event)
            .map_err(|_| anyhow::anyhow!("PROVIDER_LOST"))?;
        self.inflight.replace(Some((exec, tx)));
        let _flight = Flight(self);
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            self.settle(host, params, &input, &mut rx, &current),
        )
        .await;
        match result {
            Ok(Ok(value)) if self.alive() && current() => {
                self.inflight.take();
                Ok(value)
            }
            _ => Ok(self.unknown()),
        }
    }

    async fn settle(
        &self,
        host: &Host,
        params: &Value,
        input: &Value,
        rx: &mut mpsc::Receiver<Value>,
        current: &impl Fn() -> bool,
    ) -> Result<Value> {
        let reply = rx.recv().await.context("PROVIDER_LOST")?;
        ensure!(self.alive() && current(), "STALE_GENERATION");
        let op = &input["op"];
        if op == "navigate" {
            ensure!(
                reply["phase"] == "dispatched" && reply["navigationId"] == input["navigationId"],
                "PROVIDER_LOST"
            );
            let commit = rx.recv().await.context("PROVIDER_LOST")?;
            let url = target(commit["finalUrl"].as_str().context("PROVIDER_LOST")?)?;
            let origin = url.origin().ascii_serialization();
            ensure!(
                self.alive()
                    && current()
                    && commit["phase"] == "committed"
                    && commit["navigationId"] == input["navigationId"]
                    && input["allowedTarget"] == url.as_str()
                    && commit["finalOrigin"] == origin,
                "PROVIDER_LOST"
            );
            self.origin.replace(origin);
            self.document.set(self.document.get() + 1);
            self.snapshot.take();
            self.plan.take();
        } else {
            ensure!(
                reply["phase"] == "completed"
                    && reply.get("navigationId").is_none()
                    && reply.get("finalUrl").is_none()
                    && reply.get("finalOrigin").is_none(),
                "PROVIDER_LOST"
            );
            if op == "observe" {
                let mut budget = input["parameters"]["budget"]["textBytes"]
                    .as_u64()
                    .context("INVALID_PARAMS")? as usize;
                let mut nodes = Vec::new();
                for node in reply["observation"]["nodes"]
                    .as_array()
                    .context("PROVIDER_LOST")?
                    .iter()
                    .take(256)
                {
                    if node["sensitive"] != false
                        || !matches!(
                            node["role"].as_str(),
                            Some("button" | "link" | "textbox" | "text")
                        )
                    {
                        continue;
                    }
                    let text = node["name"].as_str().unwrap_or("");
                    if text.len() > budget {
                        break;
                    }
                    budget -= text.len();
                    nodes.push(
                        json!({"ref":format!("r{}",nodes.len()+1),"role":node["role"],"name":text}),
                    );
                }
                let snapshot = json!({"pageId":self.page,"snapshotId":uuid(),"nodes":nodes});
                self.snapshot.replace(Some(snapshot.clone()));
                return Ok(success(snapshot));
            }
            if op == "capture" {
                return capture::native_media(
                    host,
                    &self.project,
                    &self.page,
                    params,
                    &reply["observation"],
                )
                .await;
            }
            self.snapshot.take();
        }
        Ok(success(
            json!({"pageId":self.page,"documentGeneration":self.document.get(),"dispatch":"confirmed"}),
        ))
    }
}
