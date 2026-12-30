use super::*;
use crate::domains::nsh_browser::{BrowserRequest, Channel, View};
use std::cell::Cell;

fn loopback(origin: &str) -> bool {
    target(origin).is_ok_and(|url| match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    })
}
fn valid_origin(origin: &str) -> bool {
    origin == "about:blank"
        || target(origin).is_ok_and(|url| url.origin().ascii_serialization() == origin)
}
fn diagnostic(field: &str, reason: &str) -> Value {
    let code = match reason {
        "browser_capacity_busy" => "CONTROL_BUSY",
        "capture_not_granted" => "FORBIDDEN",
        "stale_snapshot" => "CONFLICT",
        "invalid_observation" | "unsupported_operation" => "INVALID_PARAMS",
        _ => return json!({(field):reason}),
    };
    json!({(field):code,"details":{"reason":reason}})
}
fn prepare_error(reason: &str) -> Value {
    diagnostic("error", reason)
}
fn failure(reason: &str, dispatch: &str) -> Value {
    let mut content = diagnostic("code", reason);
    content["dispatch"] = json!(dispatch);
    json!({"success":false,"contentItems":[],"structuredContent":content})
}
struct Acquisition<'a>(&'a Channel, Option<BrowserRequest>);
impl Drop for Acquisition<'_> {
    fn drop(&mut self) {
        if let Some(cmd) = self.1.take() {
            self.0.release(cmd, 0)
        }
    }
}
struct Busy<'a>(&'a Cell<bool>);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.set(false)
    }
}

impl NativePage {
    fn check_nsh(&self, view: &View, op: &str, p: &Value) -> Result<()> {
        if op == "describe" {
            return Ok(());
        }
        ensure!(p["pageId"] == self.page, "stale_snapshot");
        match op {
            "navigate" => {
                target(p["url"].as_str().context("INVALID_PARAMS")?)?;
            }
            "capture" => ensure!(
                view.capture.get() && p["scope"] == "viewport",
                "capture_not_granted"
            ),
            "observe" => ensure!(
                p["budget"]["textBytes"]
                    .as_u64()
                    .is_some_and(|n| (1..=65536).contains(&n)),
                "INVALID_PARAMS"
            ),
            "act" | "wait" => {
                let snap = self.snapshot.borrow();
                let snap = snap.as_ref().context("stale_snapshot")?;
                let action = &p["action"];
                ensure!(
                    snap["revision"] == view.revision.get()
                        && snap["snapshotId"] == p["snapshotId"]
                        && snap["nodes"]
                            .as_array()
                            .is_some_and(|nodes| nodes.iter().any(|n| n["ref"] == action["ref"])),
                    "stale_snapshot"
                );
                ensure!(
                    op == "wait"
                        || matches!(
                            action["kind"].as_str(),
                            Some(
                                "click" | "fill" | "type" | "press" | "select" | "scroll" | "wait"
                            )
                        ),
                    "unsupported_operation"
                );
                ensure!(
                    action["value"].as_str().is_none_or(|s| s.len() <= 4096),
                    "INVALID_PARAMS"
                );
            }
            _ => anyhow::bail!("unsupported_operation"),
        }
        Ok(())
    }
    pub(super) async fn nsh_tool(
        &self,
        host: &Host,
        generation: &str,
        lease: &str,
        method: &str,
        params: &Value,
        current: impl Fn() -> bool,
    ) -> Result<Value> {
        let router::Transport::Nsh {
            channel,
            view,
            acquire,
        } = &self.transport
        else {
            unreachable!()
        };
        let live = || current() && self.alive() && self.lease.borrow().as_deref() == Some(lease);
        ensure!(live(), "STALE_GENERATION");
        let args = &params["arguments"];
        let op = id(&args["operation"])?;
        let p = &args["parameters"];
        let preparing = method == "areal/browser/prepare";
        if preparing
            && !matches!(
                op,
                "describe" | "navigate" | "observe" | "capture" | "act" | "wait"
            )
        {
            return Ok(prepare_error("unsupported_operation"));
        }
        let base = BrowserRequest {
            exec: uuid(),
            op: "acquireTab".into(),
            page: self.page.clone(),
            project: self.project.clone(),
            service: generation.into(),
            thread: id(&params["threadId"])?.into(),
            view: 0,
            epoch: 0,
            origin: "about:blank".into(),
            local: false,
            url: None,
            nonce: None,
            kind: None,
            reference: None,
            value: None,
            budget: 0,
            dialog: "dismiss".into(),
        };
        if preparing && view.id.get() == 0 {
            let result = tokio::time::timeout(Duration::from_secs(11), async {
                let _guard = acquire.lock().await;
                ensure!(live(), "STALE_GENERATION");
                if view.id.get() != 0 {
                    return Ok::<_, anyhow::Error>(());
                }
                let mut pending = Acquisition(channel, Some(base.clone()));
                let reply = channel
                    .request(base.clone())
                    .await
                    .context("PROVIDER_LOST")?;
                ensure!(live(), "STALE_GENERATION");
                ensure!(
                    reply.code.as_deref() != Some("browser_capacity_busy"),
                    "browser_capacity_busy"
                );
                ensure!(
                    reply.phase == "acquired"
                        && reply.origin == "about:blank"
                        && reply.view > view.last_id.get(),
                    "PROVIDER_LOST"
                );
                view.last_id.set(reply.view);
                view.id.set(reply.view);
                view.epoch.set(reply.epoch);
                view.origin.replace(reply.origin);
                view.capture.set(false);
                view.invalidate();
                pending.1 = None;
                Ok(())
            })
            .await;
            match result {
                Ok(Ok(())) => {}
                Ok(Err(e)) => return Ok(prepare_error(&e.to_string())),
                Err(_) => return Ok(json!({"error":"BROWSER_ACQUIRE_TIMEOUT"})),
            }
        }
        if view.id.get() == 0 || view.busy.get() || !live() {
            return Ok(if preparing {
                prepare_error("browser_capacity_busy")
            } else {
                failure("stale_snapshot", "not_sent")
            });
        }
        let origin = view.origin.borrow().clone();
        ensure!(valid_origin(&origin), "STALE_GENERATION");
        let destination = if op == "navigate" {
            target(p["url"].as_str().context("INVALID_PARAMS")?)?
                .origin()
                .ascii_serialization()
        } else {
            origin.clone()
        };
        let mut original = params.clone();
        let fields = original.as_object_mut().context("INVALID_PARAMS")?;
        let approval = fields.remove("browserApproval");
        if op == "describe" {
            fields.remove("itemId");
        }
        let digest = |plan: &Value| {
            areal_local_service::storage::digest(
                json!([
                    original,
                    plan,
                    self.connection,
                    lease,
                    self.page,
                    generation,
                    view.id.get(),
                    view.revision.get()
                ])
                .to_string()
                .as_bytes(),
            )
        };
        if preparing {
            ensure!(approval.is_none(), "FORBIDDEN");
            if let Err(e) = self.check_nsh(view, op, p) {
                return Ok(prepare_error(&e.to_string()));
            }
            let plan = json!({"preparedActionId":uuid(),"providerKind":"native_webview","canonicalOp":op,"currentOrigin":origin,
                "resolvedTargetOrigin":destination,"origin":origin,"parameters":p,"operation":op,"pageId":self.page,
                "hostGeneration":params["hostGeneration"],"browserHostId":host.identity.host_id,"pageGeneration":view.id.get(),
                "controlEpoch":view.revision.get(),"documentGeneration":view.epoch.get(),"fingerprint":digest(&Value::Null)});
            let mut plans = view.plans.borrow_mut();
            if plans.len() >= 16 {
                plans.pop_front();
            }
            plans.push_back(digest(&plan));
            return Ok(plan);
        }
        let plan = &approval.context("FORBIDDEN")?["plan"];
        let consumed = {
            let key = digest(plan);
            let mut plans = view.plans.borrow_mut();
            plans
                .iter()
                .position(|p| p == &key)
                .and_then(|i| plans.remove(i))
                .is_some()
        };
        if !consumed || self.check_nsh(view, op, p).is_err() {
            return Ok(failure("stale_snapshot", "not_sent"));
        }
        if op == "describe" {
            return Ok(success(
                json!({"pageId":self.page,"origin":origin,"operations":["navigate","observe","act","wait","capture"],"actions":["click","fill","type","press","select","scroll","wait"],"captureGranted":view.capture.get()}),
            ));
        }
        let action = &p["action"];
        let start_epoch = view.epoch.get();
        let cmd = BrowserRequest {
            op: op.into(),
            view: view.id.get(),
            epoch: view.epoch.get(),
            origin,
            local: loopback(&destination),
            url: p["url"].as_str().map(String::from),
            nonce: p["snapshotId"].as_str().map(String::from),
            reference: action["ref"].as_str().map(String::from),
            kind: action["kind"].as_str().map(String::from),
            value: action["value"].as_str().map(String::from),
            budget: p["budget"]["textBytes"].as_u64().unwrap_or(0) as u32,
            dialog: if p["dialogPolicy"] == "accept" {
                "accept"
            } else {
                "dismiss"
            }
            .into(),
            ..base
        };
        let unknown = || {
            view.invalidate();
            self.snapshot.take();
            failure("outcome_unknown", "unknown")
        };
        view.busy.set(true);
        let _busy = Busy(&view.busy);
        let rev = view.revision.get();
        let local = cmd.local;
        if matches!(op, "navigate" | "act") {
            self.snapshot.take();
        }
        let Ok(Some(reply)) =
            tokio::time::timeout(Duration::from_secs(11), channel.request(cmd)).await
        else {
            return Ok(unknown());
        };
        if !live() || !valid_origin(&reply.origin) || reply.epoch < view.epoch.get() {
            return Ok(unknown());
        }
        if reply.phase == "refused_not_sent" {
            return Ok(failure(
                reply.code.as_deref().unwrap_or("stale_snapshot"),
                "not_sent",
            ));
        }
        if !matches!(reply.phase.as_str(), "completed" | "failed_after_dispatch")
            || (reply.committed
                && (reply.failed
                    || reply.committed_epoch <= start_epoch
                    || reply.committed_epoch > reply.epoch
                    || (local && !loopback(&reply.origin))))
        {
            return Ok(unknown());
        }
        if reply.epoch != view.epoch.get()
            || reply.committed
            || reply.failed
            || reply.origin != *view.origin.borrow()
        {
            view.invalidate();
            view.epoch.set(reply.epoch);
            view.origin.replace(reply.origin);
        }
        let effects = json!({"navigationCommitted":reply.committed,"provisionalFailure":reply.failed,"committedDocEpoch":reply.committed_epoch,"dialog":reply.dialog});
        if reply.phase == "failed_after_dispatch" {
            view.invalidate();
            let mut value = failure("failed_after_dispatch", "confirmed");
            value["structuredContent"]["effects"] = effects;
            value["structuredContent"]["errorCode"] = json!(reply.code);
            return Ok(value);
        }
        if matches!(op, "observe" | "capture") && rev != view.revision.get() {
            return Ok(failure("stale_snapshot", "confirmed"));
        }
        if op == "observe" {
            let nonce = reply.nonce.unwrap_or_default();
            let valid = !nonce.is_empty()
                && reply.nodes.len() <= 3000
                && reply
                    .nodes
                    .iter()
                    .enumerate()
                    .all(|(i, n)| n.reference == format!("r{}", i + 1))
                && reply.nodes.iter().map(|n| n.name.len()).sum::<usize>()
                    <= p["budget"]["textBytes"].as_u64().unwrap_or_default() as usize;
            if !valid {
                return Ok(failure("invalid_observation", "confirmed"));
            }
            let mut snap = json!({"pageId":self.page,"snapshotId":nonce,"nodes":reply.nodes,"diagnostics":reply.diagnostics.into_iter().take(12).collect::<Vec<_>>()});
            let result = success(snap.clone());
            snap["revision"] = json!(rev);
            self.snapshot.replace(Some(snap));
            return Ok(result);
        }
        if op == "capture" {
            return capture::native_media(
                host,
                &self.project,
                &self.page,
                params,
                &json!({"bytes":reply.png,"captureId":uuid()}),
            )
            .await;
        }
        Ok(success(
            json!({"pageId":self.page,"effects":effects,"dispatch":"confirmed"}),
        ))
    }
}
