//! 内容地址只用于完整性；访问权来自认证身份和会话归属。
use super::*;
use crate::model::{Model, ModelProtocol};
use areal_protocol::{MediaRef, Modality, ToolContent};

pub(crate) const MAX_UPLOAD: usize = 16 * 1024 * 1024;
const MAX_THREAD_UPLOADS: usize = 128;
const MAX_THREAD_UPLOAD_BYTES: u64 = 64 * 1024 * 1024;
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum BlobCheck {
    Digest,
    File { declared_text: bool },
    Media(String, u64),
    ToolResult(String, u64),
    FileBefore(String, u64),
}

pub(crate) struct ValidatedMedia {
    pub mime: &'static str,
    pub modality: Modality,
}

pub(crate) fn validate_media(mime: &str, bytes: &[u8]) -> Result<ValidatedMedia> {
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD {
        return Err(Error::Exhausted(
            "media must contain 1..16777216 bytes".into(),
        ));
    }
    let signature = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", Modality::Image))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("image/jpeg", Modality::Image))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("image/gif", Modality::Image))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("image/webp", Modality::Image))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        Some(("audio/wav", Modality::Audio))
    } else if bytes.starts_with(b"ID3")
        || (bytes.first() == Some(&0xff) && bytes.get(1).is_some_and(|b| b & 0xe0 == 0xe0))
    {
        Some(("audio/mpeg", Modality::Audio))
    } else if bytes.starts_with(b"%PDF-") {
        Some(("application/pdf", Modality::File))
    } else {
        None
    };
    let ambiguous = matches!(mime, "" | "application/octet-stream");
    if let Some((canonical, modality)) = signature {
        if ambiguous || mime == canonical {
            return Ok(ValidatedMedia {
                mime: canonical,
                modality,
            });
        }
        return Err(invalid("media signature does not match MIME"));
    }
    let textual = mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/ld+json"
                | "application/yaml"
                | "application/x-yaml"
                | "application/toml"
                | "application/xml"
                | "application/javascript"
                | "application/x-javascript"
                | "application/typescript"
                | "application/x-typescript"
                | "application/x-sh"
                | "application/x-shellscript"
                | "application/x-python"
                | "application/x-httpd-php"
                | "application/csv"
                | "application/sql"
        )
        || mime.ends_with("+json")
        || mime.ends_with("+xml");
    if !ambiguous && !textual {
        return Err(invalid(
            "unsupported MIME or media signature does not match MIME",
        ));
    }
    if (bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"PK\x05\x06")
        || bytes.starts_with(b"PK\x07\x08"))
        || bytes.starts_with(b"\x7fELF")
        || bytes.starts_with(b"\xd0\xcf\x11\xe0")
        || bytes.starts_with(b"\x1f\x8b")
        || bytes.starts_with(b"SQLite format 3")
        || bytes.starts_with(b"%PDF-")
        || bytes.starts_with(b"RIFF")
        || bytes.starts_with(b"7z\xbc\xaf\x27\x1c")
        || bytes.starts_with(b"Rar!")
        || bytes.get(257..262) == Some(b"ustar")
        || bytes
            .iter()
            .any(|b| *b < 0x20 && !matches!(*b, b'\t' | b'\n' | b'\r'))
    {
        return Err(invalid(
            "unsupported binary file; attach a UTF-8 text or source file",
        ));
    }
    let text =
        std::str::from_utf8(bytes).map_err(|_| invalid("text file must contain valid UTF-8"))?;
    if text
        .chars()
        .any(|character| character.is_control() && !matches!(character, '\t' | '\n' | '\r'))
    {
        return Err(invalid("unsupported binary controls in UTF-8 text file"));
    }
    Ok(ValidatedMedia {
        mime: "text/plain",
        modality: Modality::File,
    })
}

impl Engine {
    pub(crate) fn validate_fork_model_compatibility(
        &self,
        thread: &Thread,
        model: &dyn Model,
    ) -> Result<()> {
        if let Some(history_seed) = thread.model_history_seed() {
            let prefix = self
                .store
                .read_fork_snapshot(&history_seed.snapshot_id)
                .map_err(|e| Error::Storage(e.to_string()))?;
            self.validate_replay_model_compatibility(Some(thread), &prefix, model)?;
        }
        for item in thread.turns.iter().flat_map(|turn| &turn.items) {
            if let Item::UserMessage { content, .. } = item {
                self.validate_replay_input(Some(thread), content, &model.capabilities())?;
            }
        }
        Ok(())
    }

    /// 创建时验证整个继承前缀，拒绝任何目标适配器会丢失的上下文或媒体。
    pub(crate) async fn validate_fork_replay(
        &self,
        prefix: &[Turn],
        model: &dyn Model,
    ) -> Result<()> {
        self.validate_replay_model_compatibility(None, prefix, model)?;
        // 只在本次派生内合并读取。每条引用的用途和声明仍独立校验，绝不跨请求缓存内容。
        let mut blobs = BTreeMap::<String, std::collections::BTreeSet<BlobCheck>>::new();
        let mut add = |uri: &str, check| {
            blobs.entry(uri.to_owned()).or_default().insert(check);
        };
        for item in prefix.iter().flat_map(|turn| &turn.items) {
            match item {
                Item::UserMessage { content, .. } => {
                    for input in content {
                        match input {
                            Input::Image { url, .. } | Input::Audio { url }
                                if url.starts_with("areal://blob/") =>
                            {
                                add(url, BlobCheck::Digest)
                            }
                            Input::File { url, mime_type, .. }
                                if url.starts_with("areal://blob/") =>
                            {
                                add(
                                    url,
                                    BlobCheck::File {
                                        declared_text: mime_type.as_deref() == Some("text/plain"),
                                    },
                                )
                            }
                            Input::LocalImage { .. } | Input::LocalAudio { .. } => {
                                return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE"));
                            }
                            _ => {}
                        }
                    }
                }
                Item::AgentMedia { media, .. } => {
                    add(
                        &media.uri,
                        BlobCheck::Media(media.mime_type.clone(), media.size_bytes),
                    );
                }
                Item::DynamicToolCall {
                    content_items,
                    execution,
                    ..
                } => {
                    for value in content_items.iter().flatten() {
                        match serde_json::from_value::<ToolContent>(value.clone())
                            .map_err(invalid)?
                        {
                            ToolContent::ArealMedia { media, .. } => add(
                                &media.uri,
                                BlobCheck::Media(media.mime_type, media.size_bytes),
                            ),
                            ToolContent::InputText { .. } => {}
                            ToolContent::InlineMedia { .. } => {
                                return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE"));
                            }
                        }
                    }
                    if let Some(media) = &execution.result_snapshot {
                        add(
                            &media.uri,
                            BlobCheck::ToolResult(media.mime_type.clone(), media.size_bytes),
                        );
                    }
                    if let Some(media) = &execution.file_before {
                        add(
                            &media.uri,
                            BlobCheck::FileBefore(media.mime_type.clone(), media.size_bytes),
                        );
                    }
                }
                _ => {}
            }
        }
        let capabilities = model.capabilities();
        for (uri, checks) in blobs {
            let incompatible = || invalid("MODEL_CONTEXT_INCOMPATIBLE");
            let id = uri.strip_prefix("areal://blob/").ok_or_else(incompatible)?;
            let bytes = self.store.read_blob(id).await.map_err(|_| incompatible())?;
            if format!("{:x}", Sha256::digest(&bytes)) != id {
                return Err(incompatible());
            }
            let size = bytes.len() as u64;
            for check in checks {
                let valid = match check {
                    BlobCheck::Digest => true,
                    BlobCheck::File { declared_text } => {
                        let media = crate::history::validate_uploaded_media(
                            Modality::File,
                            declared_text,
                            None,
                            &bytes,
                        )
                        .map_err(invalid)?;
                        let modality = if media.mime == "text/plain" {
                            Modality::Text
                        } else {
                            Modality::File
                        };
                        if !capabilities.supports_input(modality) {
                            return Err(invalid("MODEL_MODALITY_INCOMPATIBLE"));
                        }
                        true
                    }
                    BlobCheck::Media(mime, n) => n == size && validate_media(&mime, &bytes).is_ok(),
                    BlobCheck::ToolResult(mime, n) => n == size && mime == "application/json",
                    BlobCheck::FileBefore(mime, n) => {
                        n == size
                            && mime == "application/octet-stream"
                            && bytes.len() <= areal_runtime_protocol::MAX_EDIT_FILE
                    }
                };
                if !valid {
                    return Err(incompatible());
                }
            }
        }
        Ok(())
    }

    pub async fn upload_blob(
        self: &Arc<Self>,
        thread_id: String,
        identity: String,
        call: Option<areal_protocol::blob::ToolBlobOwner>,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<MediaRef> {
        let mime = validate_media(&mime, &bytes)?.mime.to_owned();
        self.mutate(move |engine| async move {
            if !engine.accepting_work() {
                return Err(Error::Closed);
            }
            let cell = engine.cell(&thread_id).await?;
            let mut state = cell.state.lock().await;
            engine.ensure_hook_session_open(&cell, &state.thread)?;
            if let Some(owner) = &call {
                let host = cell
                    .bindings
                    .read()
                    .await
                    .host
                    .clone()
                    .ok_or(Error::Conflict)?;
                let active = state
                    .active
                    .as_ref()
                    .filter(|a| !a.cancel.is_cancelled())
                    .ok_or(Error::Conflict)?;
                let turn = state
                    .thread
                    .turns
                    .last()
                    .filter(|t| t.id == active.id)
                    .ok_or(Error::Conflict)?;
                if host.identity() != identity
                    || host.id() != owner.generation()
                    || host.is_closed()
                    || !turn.items.iter().any(|item| {
                        matches!(item, Item::DynamicToolCall { id, call_id, execution, .. }
                        if execution.backend.as_deref() == Some("client")
                            && execution.outcome == areal_protocol::ToolOutcome::Running
                            && owner.matches(&turn.id, id, call_id))
                    })
                {
                    return Err(Error::Conflict);
                }
            }
            let uploads = state
                .thread
                .desktop
                .as_ref()
                .map_or(&[][..], |data| data.uploads.as_slice());
            let size_bytes = bytes.len() as u64;
            let would_exceed = uploads.len() >= MAX_THREAD_UPLOADS
                || uploads.iter().fold(size_bytes, |total, media| {
                    total.saturating_add(media.size_bytes)
                }) > MAX_THREAD_UPLOAD_BYTES;
            let bytes = if would_exceed {
                let exhausted = || Error::Exhausted("thread upload quota reached".into());
                let same_metadata =
                    |old: &MediaRef| old.size_bytes == size_bytes && old.mime_type == mime;
                if !uploads.iter().any(same_metadata) {
                    return Err(exhausted());
                }
                // 仅在需要确认旧引用时另算摘要；先拒绝新内容，避免写出没有引用的 blob。
                let (uri, bytes) = tokio::task::spawn_blocking(move || {
                    (format!("areal://blob/{:x}", Sha256::digest(&bytes)), bytes)
                })
                .await
                .map_err(|error| Error::Storage(error.to_string()))?;
                if !uploads
                    .iter()
                    .any(|old| old.uri == uri && same_metadata(old))
                {
                    return Err(exhausted());
                }
                bytes
            } else {
                bytes
            };
            let media = engine.store.save_blob(mime, bytes).await.map_err(invalid)?;
            if let Some(old) = uploads.iter().find(|old| old.uri == media.uri) {
                if old.mime_type != media.mime_type || old.size_bytes != media.size_bytes {
                    return Err(invalid("stored upload metadata does not match content"));
                }
                return Ok(old.clone());
            }
            let mut candidate = state.thread.clone();
            candidate
                .desktop
                .get_or_insert_with(Default::default)
                .uploads
                .push(media.clone());
            engine.persist(&candidate).await?;
            state.thread = candidate;
            Ok(media)
        })
        .await
    }
    pub async fn thread_blob(&self, thread_id: &str, blob: &str) -> Result<Vec<u8>> {
        let thread = self.read(thread_id, true).await?;
        let uri = format!("areal://blob/{blob}");
        let snapshot = match &thread.conversation {
            Some(areal_protocol::Conversation::Fork { history_seed, .. }) => {
                Some(&history_seed.snapshot_id)
            }
            Some(areal_protocol::Conversation::Side {
                reference_snapshot, ..
            }) => Some(&reference_snapshot.snapshot_id),
            _ => None,
        };
        let inherited = match snapshot {
            Some(snapshot) => self
                .store
                .read_fork_snapshot(snapshot)
                .map_err(|e| Error::Storage(e.to_string()))?,
            None => Vec::new(),
        };
        let associated=thread.desktop.as_ref().is_some_and(|d|d.uploads.iter().any(|m|m.uri==uri))
            || thread.turns.iter().chain(inherited.iter()).flat_map(|t|&t.items).any(|item| match item {
                Item::UserMessage { content, .. } => content.iter().any(|input| matches!(input,
                    Input::Image { url, .. } | Input::Audio { url } | Input::File { url, .. } if url == &uri)),
                Item::AgentMedia { media, .. } => media.uri == uri,
                Item::DynamicToolCall { content_items, execution, .. } => execution.result_snapshot.as_ref().is_some_and(|m|m.uri==uri)
                    || execution.file_before.as_ref().is_some_and(|m|m.uri==uri)
                    || content_items.as_ref().is_some_and(|items|items.iter().any(|c|c["media"]["uri"]==uri)),
                _ => false,
            });
        if !associated {
            return Err(Error::NotFound);
        }
        let bytes = self.read_blob(blob).await?;
        if format!("{:x}", Sha256::digest(&bytes)) != blob {
            return Err(Error::NotFound);
        }
        Ok(bytes)
    }
    pub(crate) async fn materialize_tool_media(
        &self,
        cell: &Cell,
        content: &mut [ToolContent],
    ) -> Result<()> {
        use base64::Engine as _;
        let configuration = cell
            .state
            .lock()
            .await
            .thread
            .turns
            .last()
            .and_then(|t| t.configuration.clone())
            .unwrap_or_default();
        let capabilities = self.configured_model(&configuration)?.capabilities();
        let mut total = 0;
        for item in content {
            if let ToolContent::InlineMedia {
                modality,
                mime_type,
                data_base64,
            } = item
            {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data_base64)
                    .map_err(invalid)?;
                let actual = validate_media(mime_type, &bytes)?.modality;
                if &actual != modality || !capabilities.supports_input(actual) {
                    return Err(invalid("model does not support tool media modality"));
                }
                total += bytes.len();
                if total > MAX_UPLOAD {
                    return Err(Error::Exhausted("tool media exceeds 16 MiB".into()));
                }
                let media = self
                    .store
                    .save_blob(mime_type.clone(), bytes)
                    .await
                    .map_err(invalid)?;
                *item = ToolContent::ArealMedia {
                    modality: actual,
                    media,
                };
                continue;
            }
            if let ToolContent::ArealMedia { modality, media } = item {
                if !capabilities.supports_input(*modality) {
                    return Err(invalid("model does not support tool media modality"));
                }
                let state = cell.state.lock().await;
                if !state.thread.desktop.as_ref().is_some_and(|d| {
                    d.uploads.iter().any(|m| {
                        m.uri == media.uri
                            && m.mime_type == media.mime_type
                            && m.size_bytes == media.size_bytes
                    })
                }) {
                    return Err(invalid(
                        "media reference is not an upload owned by this thread",
                    ));
                }
                drop(state);
                let blob = media
                    .uri
                    .strip_prefix("areal://blob/")
                    .ok_or_else(|| invalid("invalid media URI"))?;
                let bytes = self.read_blob(blob).await?;
                if bytes.len() as u64 != media.size_bytes
                    || validate_media(&media.mime_type, &bytes)?.modality != *modality
                {
                    return Err(invalid("media metadata mismatch"));
                }
            }
        }
        Ok(())
    }
}

impl Engine {
    fn validate_replay_model_compatibility(
        &self,
        thread: Option<&Thread>,
        prefix: &[Turn],
        model: &dyn Model,
    ) -> Result<()> {
        let capabilities = model.capabilities();
        for item in prefix.iter().flat_map(|turn| &turn.items) {
            match item {
                Item::UserMessage { content, .. } => {
                    if thread.is_some() {
                        self.validate_replay_input(thread, content, &capabilities)?;
                    } else if content.iter().any(|input| {
                        // 派生时文件可能投影为文本，等去重读取后再校验实际模态。
                        !matches!(input, Input::File { url, .. } if url.starts_with("areal://blob/"))
                            && !capabilities.supports_input(input.modality())
                    }) {
                        return Err(invalid("MODEL_MODALITY_INCOMPATIBLE"));
                    }
                }
                Item::AgentMedia { modality, .. } if !capabilities.supports_input(*modality) => {
                    return Err(invalid("MODEL_MODALITY_INCOMPATIBLE"));
                }
                Item::DynamicToolCall {
                    content_items: Some(items),
                    ..
                } => {
                    for item in items {
                        let part: ToolContent =
                            serde_json::from_value(item.clone()).map_err(invalid)?;
                        if let ToolContent::ArealMedia { modality, .. } = part
                            && !capabilities.supports_input(modality)
                        {
                            return Err(invalid("MODEL_MODALITY_INCOMPATIBLE"));
                        }
                    }
                }
                Item::ModelContext { value, .. } => match value["type"].as_str() {
                    Some("areal_request_context" | "chat_reasoning") => {}
                    Some("reasoning" | "function_call" | "areal_response_output")
                        if model.replay_protocol() == Some(ModelProtocol::Responses) => {}
                    _ => return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE")),
                },
                _ => {}
            }
        }
        Ok(())
    }
}

impl Engine {
    pub(crate) fn validate_thread_input(
        &self,
        thread: &Thread,
        input: &[Input],
        capabilities: &ModelCapabilities,
    ) -> Result<()> {
        self.validate_uploads(thread, input)?;
        validate_input(&self.project_input(Some(thread), input)?, capabilities)
    }

    fn validate_replay_input(
        &self,
        thread: Option<&Thread>,
        input: &[Input],
        capabilities: &ModelCapabilities,
    ) -> Result<()> {
        if self
            .project_input(thread, input)?
            .iter()
            .any(|item| !capabilities.supports_input(item.modality()))
        {
            return Err(invalid("MODEL_MODALITY_INCOMPATIBLE"));
        }
        Ok(())
    }

    fn project_input(&self, thread: Option<&Thread>, input: &[Input]) -> Result<Vec<Input>> {
        input
            .iter()
            .map(|item| {
                let Input::File { url, .. } = item else {
                    return Ok(item.clone());
                };
                if !url.starts_with("areal://blob/") {
                    return Ok(item.clone());
                }
                let media = thread
                    .and_then(|thread| thread.desktop.as_ref())
                    .and_then(|data| data.uploads.iter().find(|media| &media.uri == url));
                match crate::history::uploaded_content_with_media(item, media, &self.store)
                    .map_err(invalid)?
                {
                    ContentPart::Text(text) => Ok(Input::text(text)),
                    _ => Ok(item.clone()),
                }
            })
            .collect()
    }

    pub(crate) fn validate_uploads(&self, thread: &Thread, input: &[Input]) -> Result<()> {
        for item in input {
            let uri = match item {
                Input::Image { url, .. } | Input::Audio { url } | Input::File { url, .. } => url,
                _ => continue,
            };
            if let Some(id) = uri.strip_prefix("areal://blob/") {
                self.store.blob_path(id).map_err(invalid)?;
                let media = thread
                    .desktop
                    .as_ref()
                    .and_then(|d| d.uploads.iter().find(|m| &m.uri == uri))
                    .ok_or_else(|| invalid("upload does not belong to this Thread"))?;
                let modality = if media.mime_type.starts_with("image/") {
                    Modality::Image
                } else if media.mime_type.starts_with("audio/") {
                    Modality::Audio
                } else {
                    Modality::File
                };
                if item.modality() != modality {
                    return Err(invalid("upload modality mismatch"));
                }
            }
        }
        Ok(())
    }
}
