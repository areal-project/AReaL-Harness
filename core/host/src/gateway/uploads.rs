use super::*;
use crate::server::conversation_media;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
};

pub(super) const METHODS: &[&str] = &["attachment.upload", "attachment.read"];

/// 单块原始字节上限；base64 后仍远小于 1 MiB 的帧上限。
pub(crate) const CHUNK_BYTES: usize = 256 * 1024;
const ACTIVE: usize = 4;
const RECEIPTS: usize = 64;
const UPLOAD_IDS: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq)]
enum UploadPhase {
    Buffered,
    Dispatched,
}

// 同一连接的队列和实际写入者共用这份有界记录；回收大缓冲、淘汰回执都不能抹去派发事实。
#[derive(Clone, Default)]
pub(crate) struct UploadAdmissions(Rc<RefCell<HashMap<String, UploadPhase>>>);

impl UploadAdmissions {
    pub(crate) fn request_id(request: &Value) -> Option<String> {
        let id = request["params"]["uploadId"].as_str()?;
        if request["method"] != "attachment.upload" || id.len() != 36 {
            return None;
        }
        uuid::Uuid::parse_str(id).ok().map(|uuid| uuid.to_string())
    }

    pub(crate) fn never_dispatched(&self, id: &str) -> bool {
        self.0.borrow().get(id) != Some(&UploadPhase::Dispatched)
    }

    pub(crate) fn annotate_error(&self, request: &Value, error: &mut Value) {
        let Some(id) = Self::request_id(request) else {
            return;
        };
        if self.never_dispatched(&id) {
            error["submissionUnknown"] = json!(false);
        } else if matches!(
            error["code"].as_str(),
            Some(
                "CORE_UNAVAILABLE"
                    | "CLOUD_DISCONNECTED"
                    | "CLOUD_CONNECTION_CLOSED"
                    | "RESYNC_REQUIRED"
                    | "GRANT_CHANGED"
                    | "FORBIDDEN"
                    | "CAPACITY_EXCEEDED"
                    | "SUBMISSION_UNKNOWN"
            )
        ) {
            // 收到这些错误只说明当前不能取得原回执，前缀重传也不能把原写入降为未发生。
            error["submissionUnknown"] = json!(true);
        }
    }

    fn contains(&self, id: &str) -> bool {
        self.0.borrow().contains_key(id)
    }

    fn admit(&self, id: String) -> Result<()> {
        let mut ids = self.0.borrow_mut();
        ensure!(ids.len() < UPLOAD_IDS, "CAPACITY_EXCEEDED");
        ids.insert(id, UploadPhase::Buffered);
        Ok(())
    }

    fn mark_dispatched(&self, id: &str) {
        *self.0.borrow_mut().get_mut(id).expect("admitted upload") = UploadPhase::Dispatched;
    }
}

#[derive(Default)]
pub(super) struct Uploads {
    active: HashMap<String, Upload>,
    done: VecDeque<UploadReceipt>,
    // 即使回执过期或旧代缓冲回收，原 ID 也不能再被当作新提交。
    pub(super) admitted: UploadAdmissions,
    unconfirmed: HashMap<String, UploadTarget>,
}

#[derive(PartialEq, Eq)]
struct UploadTarget {
    project: String,
    service: UploadService,
    thread: String,
    mime: String,
    size: usize,
}

#[derive(PartialEq, Eq)]
struct UploadService {
    generation: String,
    cloud_lease: Option<String>,
}

impl UploadService {
    fn ready(host: &Host, project: &str) -> Option<Self> {
        if crate::server::cloud_sessions::CloudSessions::is_virtual(project) {
            let scope = host
                .gateway
                .workbench
                .cloud
                .sessions
                .scope(host, project)
                .ok()?;
            return Some(Self {
                generation: scope.identity.1,
                cloud_lease: Some(scope.lease),
            });
        }
        let slots = host.slots.borrow();
        let slot = slots.get(project)?;
        let service = slot.service.as_ref()?;
        (slot.state == "ready"
            && !slot.uncertain_start
            && slot.writer.is_some()
            && service.state == areal_protocol::service::State::Ready
            && service.owner.as_ref() == Some(&host.owner()))
        .then(|| Self {
            generation: service.identity.generation.clone(),
            cloud_lease: None,
        })
    }
}

struct Upload {
    target: UploadTarget,
    bytes: Vec<u8>,
}

impl Uploads {
    fn retire_superseded(
        &mut self,
        target: &UploadTarget,
        ready: impl Fn(&str) -> Option<UploadService>,
    ) {
        let full = self.active.len() == ACTIVE;
        self.active.retain(|_, upload| {
            let original = &upload.target;
            if original.project == target.project {
                if original.service == target.service {
                    return true;
                }
            } else if !full {
                return true;
            }
            // 仅由已经就绪的继任者证明旧缓冲不可继续；缺少观察或暂时离线不证明换代。
            ready(&original.project).is_none_or(|service| service == original.service)
        });
    }
}

#[cfg(test)]
#[test]
fn upload_buffers_require_a_verified_cloud_lease_even_when_generation_is_unchanged() {
    let service = |lease: &str| UploadService {
        generation: "unchanged".into(),
        cloud_lease: Some(lease.into()),
    };
    let target = |lease: &str| UploadTarget {
        project: "cloud-session:original".into(),
        service: service(lease),
        thread: "thread".into(),
        mime: "text/plain".into(),
        size: 2,
    };
    let mut uploads = Uploads::default();
    for index in 0..ACTIVE {
        let id = index.to_string();
        uploads.admitted.admit(id.clone()).unwrap();
        uploads.active.insert(
            id,
            Upload {
                target: target("old"),
                bytes: vec![1],
            },
        );
    }
    uploads.retire_superseded(&target("new"), |_| None);
    assert_eq!(uploads.active.len(), ACTIVE);
    uploads.retire_superseded(&target("new"), |_| Some(service("old")));
    assert_eq!(uploads.active.len(), ACTIVE);
    uploads.retire_superseded(&target("new"), |_| Some(service("new")));
    assert!(uploads.active.is_empty());
    assert!((0..ACTIVE).all(|index| uploads.admitted.contains(&index.to_string())));
}

struct UploadReceipt {
    id: String,
    target: UploadTarget,
    original_final: (usize, String),
    verified_final: Option<(usize, String)>,
    result: Value,
    replay: Option<UploadReplay>,
}

#[derive(Default)]
struct UploadReplay {
    digest: Sha256,
    next: usize,
    last: Option<(usize, String)>,
}

impl UploadReceipt {
    fn replay(&mut self, chunk: &Chunk, bytes: &[u8]) -> Result<Value> {
        let fingerprint = (chunk.offset, areal_local_service::storage::digest(bytes));
        if self.replay.is_none()
            && chunk.offset + bytes.len() == self.target.size
            && (fingerprint == self.original_final
                || self.verified_final.as_ref() == Some(&fingerprint))
        {
            return Ok(self.result.clone());
        }
        // 客户端也可以用原 ID 从首块重新发送。只累计摘要，完整内容匹配后才交付旧回执。
        if chunk.offset == 0 {
            self.replay = Some(UploadReplay::default());
        }
        let replay = self.replay.as_mut().context("COMMAND_CONFLICT")?;
        if replay.next == chunk.offset {
            replay.digest.update(bytes);
            replay.next += bytes.len();
            replay.last = Some(fingerprint);
        } else {
            ensure!(
                replay.last.as_ref() == Some(&fingerprint),
                "COMMAND_CONFLICT"
            );
        }
        if replay.next < self.target.size {
            return Ok(json!({"uploadId":self.id,"receivedBytes":replay.next}));
        }
        // 完整摘要不符时保留失败的重传：重试同一末块仍冲突，直到调用方从首块重新开始。
        ensure!(
            self.result["attachment"]["uri"]
                == format!("areal://blob/{:x}", replay.digest.clone().finalize()),
            "COMMAND_CONFLICT"
        );
        self.verified_final = self.replay.take().unwrap().last;
        Ok(self.result.clone())
    }
}

pub(super) struct Download {
    project: String,
    generation: String,
    thread_id: String,
    uri: String,
    bytes: Vec<u8>,
    mime: String,
    expires: Instant,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DownloadChunk {
    thread_id: String,
    uri: String,
    offset: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Chunk {
    thread_id: String,
    upload_id: String,
    mime_type: String,
    size_bytes: usize,
    offset: usize,
    base64: String,
}

impl Session {
    pub(super) async fn read_attachment(
        &mut self,
        project: &str,
        request: &Value,
    ) -> Result<Value> {
        let context = &request["context"];
        ensure!(self.local && self.gui_write, "FORBIDDEN");
        ensure!(
            request.get("commandId").is_none()
                && exact(
                    context,
                    &[
                        "projectId",
                        "gatewayGeneration",
                        "grantRevision",
                        "serviceGeneration"
                    ]
                ),
            "INVALID_PARAMS"
        );
        let chunk: DownloadChunk =
            serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
        ensure!(
            !chunk.thread_id.is_empty()
                && chunk.thread_id.len() <= 128
                && chunk.offset < conversation_media::MAX_BYTES
                && chunk.offset.is_multiple_of(CHUNK_BYTES),
            "INVALID_PARAMS"
        );
        conversation_media::digest(&chunk.uri)?;
        let generation = text(context, "serviceGeneration")?;
        let (id, current) = self.project(project)?;
        let guard = || -> Result<()> {
            self.authorize(Some(project), "manage")?;
            ensure!(
                context["gatewayGeneration"] == self.generation
                    && context["grantRevision"] == self.grant["revision"]
                    && current == generation
                    && self.project(project)? == (id.clone(), current.clone()),
                "RESYNC_REQUIRED"
            );
            Ok(())
        };
        guard()?;
        if chunk.offset == 0 {
            let (bytes, mime) = if crate::server::cloud_sessions::CloudSessions::is_virtual(&id) {
                let scope = self
                    .host
                    .gateway
                    .workbench
                    .cloud
                    .sessions
                    .scope(&self.host, &id)?;
                let result = self
                    .host
                    .schedules
                    .connections
                    .workbench_blob(
                        &self.host,
                        &id,
                        &scope.lease,
                        &json!({"operation":"read","threadId":chunk.thread_id,"uri":chunk.uri}),
                    )
                    .await?;
                (
                    STANDARD.decode(result["base64"].as_str().context("INVALID_RESPONSE")?)?,
                    text(&result, "mime")?.to_owned(),
                )
            } else {
                let service = self
                    .host
                    .slots
                    .borrow()
                    .get(&id)
                    .and_then(|slot| slot.service.clone())
                    .context("CORE_UNAVAILABLE")?;
                conversation_media::read_blob_bytes(&service, &chunk.thread_id, &chunk.uri, &guard)
                    .await?
            };
            guard()?;
            self.download = Some(Box::new(Download {
                project: id.clone(),
                generation: generation.into(),
                thread_id: chunk.thread_id.clone(),
                uri: chunk.uri.clone(),
                bytes,
                mime,
                expires: Instant::now() + Duration::from_secs(30),
            }));
        }
        let download = self
            .download
            .as_ref()
            .filter(|download| {
                download.project == id
                    && download.generation == generation
                    && download.thread_id == chunk.thread_id
                    && download.uri == chunk.uri
                    && download.expires > Instant::now()
            })
            .context("RESOURCE_UNAVAILABLE")?;
        let total = download.bytes.len();
        ensure!(
            chunk.offset < total || (total == 0 && chunk.offset == 0),
            "RESOURCE_UNAVAILABLE"
        );
        let end = (chunk.offset + CHUNK_BYTES).min(total);
        let result = json!({"projectId":context["projectId"],"serviceGeneration":generation,"threadId":chunk.thread_id,
            "uri":chunk.uri,"mimeType":download.mime,"offset":chunk.offset,"totalBytes":total,
            "nextOffset":(end < total).then_some(end),"base64":STANDARD.encode(&download.bytes[chunk.offset..end])});
        if end == total {
            self.download = None;
        }
        Ok(result)
    }

    /// 附件按 uploadId 分块送进 Host，收齐后由 Host 交给 Core；
    /// 末块重发核对原回执；已交付但结果未知时不再写入 Core。
    pub(super) async fn upload_attachment(
        &mut self,
        project: &str,
        generation: &str,
        request: &Value,
    ) -> Result<Value> {
        ensure!(
            self.gui_write
                && request.get("commandId").is_none()
                && exact(
                    &request["context"],
                    &[
                        "projectId",
                        "gatewayGeneration",
                        "grantRevision",
                        "serviceGeneration"
                    ]
                ),
            "INVALID_PARAMS"
        );
        self.authorize(Some(project), "submit")?;
        let chunk: Chunk =
            serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&chunk.base64)
            .map_err(|_| fail("INVALID_PARAMS"))?;
        let upload_id = chunk.upload_id.to_ascii_lowercase();
        ensure!(
            !chunk.thread_id.is_empty()
                && chunk.thread_id.len() <= 128
                && upload_id.len() == 36
                && uuid::Uuid::parse_str(&upload_id).is_ok()
                && !chunk.mime_type.is_empty()
                && chunk.mime_type.len() <= 128
                && chunk
                    .mime_type
                    .bytes()
                    .all(|b| b.is_ascii_graphic() || b == b' ')
                && (1..=conversation_media::MAX_BYTES).contains(&chunk.size_bytes)
                && (1..=CHUNK_BYTES).contains(&bytes.len())
                && chunk.offset.saturating_add(bytes.len()) <= chunk.size_bytes,
            "INVALID_PARAMS"
        );
        ensure!(
            request["context"]["gatewayGeneration"] == self.generation
                && request["context"]["grantRevision"] == self.grant["revision"],
            "RESYNC_REQUIRED"
        );
        let id = self.project_id(project)?;
        let cloud_scope = crate::server::cloud_sessions::CloudSessions::is_virtual(&id)
            .then(|| {
                self.host
                    .gateway
                    .workbench
                    .cloud
                    .sessions
                    .scope(&self.host, &id)
            })
            .transpose()?;
        let target = UploadTarget {
            project: id.clone(),
            service: UploadService {
                generation: generation.into(),
                cloud_lease: cloud_scope.as_ref().map(|scope| scope.lease.clone()),
            },
            thread: chunk.thread_id.clone(),
            mime: chunk.mime_type.clone(),
            size: chunk.size_bytes,
        };
        if let Some(index) = self
            .uploads
            .done
            .iter()
            .position(|receipt| receipt.id == upload_id)
        {
            ensure!(
                self.uploads.done[index].target == target,
                "COMMAND_CONFLICT"
            );
            self.confirm_upload_receipt(project, &target).await?;
            return self.uploads.done[index].replay(&chunk, &bytes);
        }
        let (_, current) = self.project(project).map_err(|error| {
            if error.to_string() == "CORE_UNAVAILABLE"
                && self.uploads.admitted.never_dispatched(&upload_id)
            {
                fail("RESOURCE_UNAVAILABLE")
            } else {
                error
            }
        })?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        if let Some(original) = self.uploads.unconfirmed.get(&upload_id) {
            ensure!(*original == target, "COMMAND_CONFLICT");
            return Err(fail("SUBMISSION_UNKNOWN"));
        }
        self.uploads
            .retire_superseded(&target, |project| UploadService::ready(&self.host, project));
        let upload = match self.uploads.active.get_mut(&upload_id) {
            Some(upload) => {
                ensure!(upload.target == target, "COMMAND_CONFLICT");
                upload
            }
            None => {
                ensure!(
                    !self.uploads.admitted.contains(&upload_id),
                    "COMMAND_CONFLICT"
                );
                ensure!(chunk.offset == 0, "TARGET_CHANGED");
                ensure!(self.uploads.active.len() < ACTIVE, "CAPACITY_EXCEEDED");
                self.uploads.admitted.admit(upload_id.clone())?;
                self.uploads
                    .active
                    .entry(upload_id.clone())
                    .or_insert(Upload {
                        target,
                        bytes: Vec::with_capacity(chunk.size_bytes),
                    })
            }
        };
        if chunk.offset < upload.bytes.len() {
            // 回复丢失后的重发：内容必须和已收的一致。
            ensure!(
                upload.bytes.get(chunk.offset..chunk.offset + bytes.len()) == Some(&bytes[..]),
                "COMMAND_CONFLICT"
            );
        } else {
            ensure!(chunk.offset == upload.bytes.len(), "TARGET_CHANGED");
            upload.bytes.extend_from_slice(&bytes);
        }
        let received = chunk.offset + bytes.len();
        if received < upload.target.size {
            return Ok(json!({"uploadId":upload_id,"receivedBytes":received}));
        }
        let Upload {
            target,
            bytes: body,
        } = self.uploads.active.remove(&upload_id).unwrap();
        // 派发前记下原身份，即使在等待 HTTP 时取消也不能重新 POST 已被别处释放的附件。
        self.uploads.admitted.mark_dispatched(&upload_id);
        self.uploads.unconfirmed.insert(upload_id.clone(), target);
        let uploaded = async {
            if let Some(scope) = cloud_scope {
                use base64::Engine;
                self.host.schedules.connections.workbench_blob(&self.host, &id, &scope.lease,
                &json!({"operation":"upload","threadId":chunk.thread_id,"mime":chunk.mime_type,
                    "base64":base64::engine::general_purpose::STANDARD.encode(body)})).await
            } else {
                let service = self
                    .host
                    .slots
                    .borrow()
                    .get(&id)
                    .and_then(|slot| slot.service.clone())
                    .context("RESOURCE_UNAVAILABLE")?;
                conversation_media::upload(&service, &chunk.thread_id, &chunk.mime_type, body).await
            }
        }
        .await;
        let media = match uploaded {
            Ok(media) => media,
            Err(error) => {
                if error.to_string() != "SUBMISSION_UNKNOWN" {
                    self.uploads.unconfirmed.remove(&upload_id);
                }
                self.authorize(Some(project), "submit")?;
                ensure!(
                    self.project(project)? == (id, generation.into()),
                    "RESYNC_REQUIRED"
                );
                return Err(error);
            }
        };
        let target = self.uploads.unconfirmed.remove(&upload_id).unwrap();
        let receipt = json!({"uploadId":upload_id,"receivedBytes":received,"attachment":media});
        if self.uploads.done.len() == RECEIPTS {
            self.uploads.done.pop_front();
        }
        // Core 已核实内容和归属。先保存原回执，再检查能否向调用方交付，避免重试又上传。
        self.uploads.done.push_back(UploadReceipt {
            id: upload_id,
            original_final: (chunk.offset, areal_local_service::storage::digest(&bytes)),
            verified_final: None,
            target,
            result: receipt.clone(),
            replay: None,
        });
        self.confirm_upload_receipt(project, &self.uploads.done.back().unwrap().target)
            .await?;
        Ok(receipt)
    }

    async fn confirm_upload_receipt(&self, project: &str, target: &UploadTarget) -> Result<()> {
        self.authorize(Some(project), "submit")?;
        ensure!(
            self.project_id(project)? == target.project,
            "RESYNC_REQUIRED"
        );
        let retry_observation = self
            .host
            .slots
            .borrow()
            .get(&target.project)
            .is_some_and(|slot| {
                slot.state == "unavailable"
                    && slot.probe_failures > 0
                    && !slot.uncertain_start
                    && slot.writer.is_some()
                    && slot.service.as_ref().is_some_and(|service| {
                        service.state == areal_protocol::service::State::Ready
                            && service.owner.as_ref() == Some(&self.host.owner())
                            && service.identity.generation == target.service.generation
                    })
            });
        if retry_observation {
            // 只读复核同一项目的存活身份，不唤醒服务，也不把已落盘回执当作 ready 的依据。
            Box::pin(self.host.project_status(&target.project)).await;
            self.authorize(Some(project), "submit")?;
        }
        let (id, generation) = self.project(project)?;
        ensure!(
            id == target.project && generation == target.service.generation,
            "RESYNC_REQUIRED"
        );
        if let Some(lease) = &target.service.cloud_lease {
            ensure!(
                self.host
                    .gateway
                    .workbench
                    .cloud
                    .sessions
                    .scope(&self.host, &id)?
                    .lease
                    == *lease,
                "RESYNC_REQUIRED"
            );
        }
        Ok(())
    }
}
