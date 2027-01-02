//! A refusal of this frame says nothing about earlier copies of the command.
//! Resolve the same principal/project as admission before declaring it unsent.
use super::*;

#[derive(Clone, Copy, PartialEq)]
enum Disposition {
    Rejected,
    Unknown,
}

pub(in crate::server) struct Composer<'a> {
    request: &'a Value,
    method: &'a str,
    command: Option<&'a str>,
}

impl<'a> Composer<'a> {
    pub(in crate::server) fn parse(request: &'a Value) -> Option<Self> {
        let method = request["method"].as_str()?;
        if !matches!(
            method,
            "session.create" | "session.send" | "session.control"
        ) {
            return None;
        }
        let command = request["commandId"]
            .as_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok());
        Some(Self {
            request,
            method,
            command,
        })
    }

    fn target(&self) -> Value {
        let params = &self.request["params"];
        let mut target = json!({});
        if let Some(project) = self.request["context"]["projectId"].as_str() {
            target["projectId"] = json!(project);
        }
        if self.method == "session.create" {
            target["requestId"] = json!(params["requestId"].as_str().or(self.command));
            return target;
        }
        if let Some(thread) = params["threadId"].as_str() {
            target["threadId"] = json!(thread);
        }
        let (id, revision) = if self.method == "session.send" {
            ("creationCommandId", "expectedConfigRevision")
        } else {
            ("operation", "expectedRevision")
        };
        if let Some(value) = params[id].as_str() {
            target[id] = json!(value);
        }
        if let Some(value) = params[revision].as_u64() {
            target[revision] = json!(value);
        }
        target
    }

    pub(super) fn rejected(&self, error: Value) -> Value {
        let mut reply = json!({"admissionState":"rejected", "error":error});
        self.attach(&mut reply, Disposition::Rejected);
        reply
    }

    fn attach(&self, reply: &mut Value, disposition: Disposition) {
        if let Some(command) = self.command {
            reply["commandId"] = json!(command);
        }
        reply["method"] = json!(self.method);
        reply["target"] = self.target();
        reply["submissionUnknown"] = json!(disposition == Disposition::Unknown);
    }

    pub(super) async fn absent(&self, session: &Session) -> Result<bool> {
        let command = self.command.context("INVALID_PARAMS")?;
        let supplied = text(&self.request["context"], "projectId")?;
        let project = if session.gui_write
            && !crate::server::cloud_sessions::CloudSessions::is_virtual(supplied)
        {
            unique_project_alias(session.bindings()?, supplied)?
        } else {
            supplied.to_owned()
        };
        if !session.local {
            session.authorize(Some(&project), "observe")?;
        }
        let pending = |id: &str| {
            session.host.gateway.get_pending_creation(
                &session.host_peer,
                &session.peer,
                &project,
                id,
            )
        };
        if self.method == "session.create"
            && pending(command).is_some_and(|entry| {
                matches!(
                    *entry.outcome.borrow(),
                    gateway_owner::PendingCreationOutcome::InFlight
                )
            })
        {
            return Ok(false);
        }
        if session.command_record(&project, command).await?.is_some() {
            return Ok(false);
        }
        // Creation-bound sends can be waiting in the FIFO or journaled in
        // the execution worktree instead of the logical creation project.
        if self.method == "session.send"
            && let Some(id) = self.request["params"]["creationCommandId"].as_str()
        {
            if pending(id).is_some_and(|entry| {
                entry
                    .fifo
                    .borrow()
                    .iter()
                    .any(|(queued, _)| queued.eq_ignore_ascii_case(command))
            }) {
                return Ok(false);
            }
            if let Some(creation) = session.command_record(&project, id).await?
                && let Some(execution) = creation["receipt"]["result"]["executionProjectId"]
                    .as_str()
                    .filter(|target| !target.is_empty() && *target != project)
            {
                return Ok(session.command_record(execution, command).await?.is_none());
            }
        }
        Ok(true)
    }

    pub(in crate::server) async fn refuse_local(
        &self,
        local: &gateway_owner::LocalSession,
        reply: &mut Value,
        duplicate: bool,
    ) {
        self.refuse(&local.0, None, reply, duplicate).await;
    }

    pub(super) async fn refuse(
        &self,
        session: &Session,
        error: Option<&anyhow::Error>,
        reply: &mut Value,
        duplicate: bool,
    ) {
        let (disposition, stage) = self.classify(session, error, reply, duplicate).await;
        self.attach(reply, disposition);
        self.warn(session, reply, stage);
    }

    async fn classify(
        &self,
        session: &Session,
        error: Option<&anyhow::Error>,
        reply: &mut Value,
        duplicate: bool,
    ) -> (Disposition, &'static str) {
        let pending = error.is_some_and(|e| e.is::<crate::journal::PendingTarget>());
        let uncertain = !pending
            && matches!(
                reply["code"].as_str(),
                Some("SUBMISSION_UNKNOWN" | "admissionUnknown" | "readError" | "COMMAND_CONFLICT")
            );
        let unknown = duplicate || uncertain || !matches!(self.absent(session).await, Ok(true));
        if pending && !unknown {
            reply["code"] = json!("SUBMISSION_PENDING");
            reply["retryable"] = json!(true);
        }

        let stage = if reply["reason"] == "commandQueueFull" {
            "queue_full"
        } else if pending || reply["code"] == "SUBMISSION_PENDING" {
            "admit_pending"
        } else if unknown {
            "reconcile"
        } else {
            "pre_admit"
        };
        (
            if unknown {
                Disposition::Unknown
            } else {
                Disposition::Rejected
            },
            stage,
        )
    }

    fn warn(&self, session: &Session, reply: &Value, stage: &str) {
        eprintln!("WARN composer {}", self.diagnostic(session, reply, stage));
    }

    pub(super) fn diagnostic(&self, session: &Session, reply: &Value, stage: &str) -> Value {
        // Only verified project labels, UUIDs and public error codes. Never log a raw
        // method, error chain, wire detail, payload or unvalidated correlation ID.
        let project = self.request["context"]["projectId"]
            .as_str()
            .or_else(|| reply["target"]["projectId"].as_str())
            .and_then(|id| session.verified_project_label(id));
        let thread = reply["target"]["threadId"]
            .as_str()
            .or_else(|| self.request["params"]["threadId"].as_str())
            .and_then(|id| uuid::Uuid::parse_str(id).ok());
        let code = reply["code"]
            .as_str()
            .or_else(|| reply["error"]["code"].as_str())
            .map(|code| match code {
                "INPUT_LIMIT_EXCEEDED"
                | "MODEL_REASONING_EFFORT_UNSUPPORTED"
                | "UNSUPPORTED_PROFILE"
                | "methodNotFound"
                | "unsupportedVersion" => code,
                _ => error_code(code),
            })
            .unwrap_or(if reply["submissionUnknown"] == true {
                "SUBMISSION_UNKNOWN"
            } else {
                "REJECTED"
            });
        json!({
            "command_id":self.command, "method":self.method, "project_id":project, "thread_id":thread,
            "stage":stage,"code":code,"submission_unknown":reply["submissionUnknown"] == true,
            "has_target":reply["target"].is_object()
        })
    }
}

impl Session {
    pub(super) fn composer_result(&self, request: &Value, result: &mut Value) {
        let read = request["method"] == "command.read";
        if !read && Composer::parse(request).is_none() {
            return;
        }
        if let Some(target) = result.get("target").and_then(Value::as_object)
            && matches!(
                result["method"].as_str(),
                Some("session.send" | "session.control" | "session.create")
            )
        {
            let needs_request_id =
                result["method"] == "session.create" && !target.contains_key("requestId");
            if !target.contains_key("projectId") && request["context"]["projectId"].is_string() {
                result["target"]["projectId"] = request["context"]["projectId"].clone();
            }
            if needs_request_id {
                result["target"]["requestId"] = result["commandId"].clone();
            }
        }
        if result["admissionState"] != "rejected" && result["submissionUnknown"] != true {
            return;
        }
        let Some(composer) = Composer::parse(if read { result } else { request }) else {
            return;
        };
        let stage = if read {
            "reconcile"
        } else if result["error"]["stage"] == "pre_dispatch" {
            "pre_dispatch"
        } else if result["error"]["code"] == "RESYNC_REQUIRED" {
            "pre_admit"
        } else if result["admissionState"] == "pending" {
            "reconcile"
        } else {
            "dispatched"
        };
        composer.warn(self, result, stage);
    }

    pub(super) async fn remote_error(&self, request: &Value, error: &anyhow::Error) -> Value {
        let mut response = self.format_error_response(request, error);
        let Some(composer) = Composer::parse(request) else {
            return response;
        };
        let details = &mut response["error"];
        let (disposition, stage) = composer.classify(self, Some(error), details, false).await;
        // RemoteError denies extra fields. Only RemoteCommandResult carries
        // method and target. Preserve RPC errors for ambiguous submissions.
        if disposition == Disposition::Unknown {
            details["submissionUnknown"] = json!(true);
            composer.warn(self, details, stage);
            return response;
        }
        details["submissionUnknown"] = json!(false);
        let result = composer.rejected(details.take());
        composer.warn(self, &result, stage);
        json!({"id":request["id"], "result":result})
    }
}

/// Only the transport's before-send marker or an explicit negative Core
/// outcome can settle a journaled operation. A lost reply is neither.
pub(super) fn rejection(error: &anyhow::Error) -> Option<Value> {
    use crate::server::schedule_connection::{PreDispatchError, RpcFailure};
    if error.is::<PreDispatchError>() {
        return Some(json!({"code":error_code(&error.to_string()),"stage":"pre_dispatch"}));
    }
    let failure = &error.downcast_ref::<RpcFailure>()?.0;
    if !matches!(
        failure["data"]["outcome"]["kind"].as_str(),
        Some("rejected" | "noMutation")
    ) {
        return None;
    }
    if failure["code"] == -32602
        && failure["message"]
            .as_str()
            .is_some_and(|m| m.contains("UNSUPPORTED_PROFILE:"))
    {
        return Some(json!({"code":"UNSUPPORTED_PROFILE","coreCode":-32602}));
    }
    Some(failure.clone())
}
