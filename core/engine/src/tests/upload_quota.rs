use super::*;
use sha2::{Digest, Sha256};

async fn upload(
    engine: &Arc<Engine>,
    thread: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> Result<areal_protocol::MediaRef> {
    engine
        .upload_blob(thread.into(), "owner".into(), None, mime.into(), bytes)
        .await
}

#[tokio::test]
async fn count_limit_replays_only_the_current_threads_reference() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap().id;
    let other = engine.create("/fixture".into()).await.unwrap().id;
    for index in 0..127 {
        upload(
            &engine,
            &thread,
            "text/plain",
            format!("quota-{index:03}").into_bytes(),
        )
        .await
        .unwrap();
    }
    let bytes = b"quota-127";
    let original = upload(&engine, &thread, "text/plain", bytes.to_vec())
        .await
        .unwrap();
    let replay = upload(&engine, &thread, "text/plain", bytes.to_vec())
        .await
        .unwrap();
    assert_eq!(json!(replay), json!(original));
    let id = original.uri.strip_prefix("areal://blob/").unwrap();
    assert_eq!(engine.thread_blob(&thread, id).await.unwrap(), bytes);
    assert!(matches!(
        engine.thread_blob(&other, id).await,
        Err(Error::NotFound)
    ));
    let stale = areal_protocol::blob::ToolBlobOwner::ByCallId {
        call_id: "stale".into(),
        generation: "old".into(),
    };
    assert!(matches!(
        engine
            .upload_blob(
                thread.clone(),
                "owner".into(),
                Some(stale),
                "text/plain".into(),
                bytes.to_vec()
            )
            .await,
        Err(Error::Conflict)
    ));

    let foreign = b"quota-new";
    let other_ref = upload(&engine, &other, "text/plain", foreign.to_vec())
        .await
        .unwrap();
    assert!(matches!(
        upload(&engine, &thread, "text/plain", foreign.to_vec()).await,
        Err(Error::Exhausted(_))
    ));
    assert!(matches!(
        engine
            .thread_blob(
                &thread,
                other_ref.uri.strip_prefix("areal://blob/").unwrap()
            )
            .await,
        Err(Error::NotFound)
    ));
    assert_eq!(
        engine
            .read(&thread, true)
            .await
            .unwrap()
            .desktop
            .unwrap()
            .uploads
            .len(),
        128
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn byte_limit_replays_only_the_matching_content_and_canonical_mime() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap().id;
    let png = |tag: u8| {
        let mut body = vec![tag; 16 * 1024 * 1024];
        body[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        body
    };
    for tag in 0..3 {
        upload(&engine, &thread, "image/png", png(tag))
            .await
            .unwrap();
    }
    let original = upload(&engine, &thread, "image/png", png(3)).await.unwrap();
    let replay = upload(&engine, &thread, "application/octet-stream", png(3))
        .await
        .unwrap();
    assert_eq!(json!(replay), json!(original));
    assert_eq!(replay.mime_type, "image/png");
    assert!(matches!(
        upload(&engine, &thread, "image/jpeg", png(3)).await,
        Err(Error::Invalid(_))
    ));
    let different = png(4);
    let digest = format!("{:x}", Sha256::digest(&different));
    assert!(matches!(
        upload(&engine, &thread, "image/png", different).await,
        Err(Error::Exhausted(_))
    ));
    assert!(!engine.store.blob_path(&digest).unwrap().exists());
    let uploads = engine
        .read(&thread, true)
        .await
        .unwrap()
        .desktop
        .unwrap()
        .uploads;
    assert_eq!(uploads.len(), 4);
    assert_eq!(
        uploads.iter().map(|m| m.size_bytes).sum::<u64>(),
        64 * 1024 * 1024
    );
    engine.shutdown().await;
}
