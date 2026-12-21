use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::{task::JoinSet, time::Instant};

// 意图只增加准入与回执读取的授权要求。实际权限来自当前连接和人工控制代际。
pub(super) fn interactive_request(method: &str, params: &Value) -> bool {
    params["userIntent"] == true
        && match method {
            "browser.capture" => matches!(params["mode"].as_str(), Some("viewport" | "element")),
            "browser.annotation.command" => params["op"] == "captureStyleTrialAfter",
            _ => false,
        }
}

fn bounds(r: &Value, w: u64, h: u64) -> Result<()> {
    for (position, extent, max) in [("x", "width", w), ("y", "height", h)] {
        let start = r[position].as_u64().context("INVALID_PARAMS")?;
        let count = r
            .get(extent)
            .map_or(Some(1), Value::as_u64)
            .context("INVALID_PARAMS")?;
        ensure!(
            start < max && count > 0 && count <= max - start,
            "CAPTURE_BLOCKED"
        );
    }
    Ok(())
}
impl Page {
    pub fn geometry(&self, params: &Value) -> Result<Option<Value>> {
        if params["mode"] == "region" {
            bounds(
                &params["rect"],
                self.viewport.borrow()["width"].as_u64().unwrap(),
                self.viewport.borrow()["height"].as_u64().unwrap(),
            )?;
        }
        if params["op"] == "pick" {
            let capture = self.capture.borrow();
            let capture = capture
                .as_ref()
                .filter(|c| c["captureId"] == params["captureId"])
                .context("CAPTURE_BLOCKED")?;
            bounds(
                &params["point"],
                capture["width"].as_u64().unwrap(),
                capture["height"].as_u64().unwrap(),
            )?;
        }
        if let Some(id) = params.get("selectionId") {
            validate_uuid(id)?;
            return Ok(self
                .selection
                .borrow()
                .as_ref()
                .filter(|s| s["selectionId"] == *id)
                .map(|s| s["rect"].clone()));
        }
        Ok(None)
    }
    pub(super) async fn media(
        &self,
        host: &Host,
        method: &str,
        params: &Value,
        result: &Value,
    ) -> Result<Value> {
        let w = self.viewport.borrow()["width"].as_u64().unwrap();
        let h = self.viewport.borrow()["height"].as_u64().unwrap();
        if matches!(method, "browser.capture" | "item/tool/call") {
            let state = self.snapshot();
            let thread = id(&state["fence"]["page"]["target"]["threadId"])?;
            let value = upload(host, &self.project, thread, method, params, result, (w, h)).await?;
            if method != "item/tool/call" {
                self.capture.replace(Some(value.clone()));
                self.selection.take();
            }
            return Ok(value);
        }
        if params["op"] == "cancel" {
            self.selection.take();
            return Ok(json!({}));
        }
        let rect = &result["rect"];
        let _: areal_protocol::host::BrowserRect = serde_json::from_value(rect.clone())?;
        bounds(rect, w, h)?;
        let value = json!({"selectionId":validate_uuid(&result["selectionId"])?,"rect":rect});
        self.selection.replace(Some(value.clone()));
        Ok(value)
    }
}
fn id_bytes(result: &Value) -> Result<&str> {
    result["bytes"].as_str().context("CAPTURE_BLOCKED")
}

pub(in crate::server) struct Frame {
    pub bytes: Vec<u8>,
    page: Rc<Page>,
    fence: Value,
    pub subscription: String,
}
impl Frame {
    pub fn current(&self, host: &Host, subscriptions: &Subscriptions) -> Result<bool> {
        if !subscriptions
            .streams()
            .any(|(id, _, _)| id == self.subscription)
        {
            return Ok(false);
        }
        // 清理或换代前排队的帧直接丢弃，不让页面独占锁中断整个连接。
        if host
            .browsers()
            .profile(&self.page.project)
            .exclusive
            .try_lock()
            .is_err()
            || self.page.validate(&self.fence).is_err()
        {
            return Ok(false);
        }
        self.page.current(host, true)?;
        Ok(true)
    }
}
// 码流中的 SOF 尺寸必须与头一致，不能只信任上游提供的解码预算。
fn dimensions(jpeg: &[u8]) -> Option<(u64, u64)> {
    let mut bytes = jpeg.strip_prefix(&[255, 216])?;
    while let [255, marker, hi, lo, rest @ ..] = bytes {
        let size = usize::from(u16::from_be_bytes([*hi, *lo])).checked_sub(2)?;
        let segment = rest.get(..size)?;
        if matches!(marker, 0xc0..=0xc2) {
            let height = u16::from_be_bytes(segment.get(1..3)?.try_into().ok()?);
            let width = u16::from_be_bytes(segment.get(3..5)?.try_into().ok()?);
            return Some((width.into(), height.into()));
        }
        if *marker == 0xda {
            return None;
        }
        bytes = &rest[size..];
    }
    None
}
fn encode(header: Value, data: &[u8]) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(&header)?;
    let hybrid = header.get("viewport").is_some();
    let (width, height, limit) = if hybrid {
        (3840, 2160, 8388608)
    } else {
        (1920, 1080, 524288)
    };
    let size = if hybrid && header["codec"] == "png" {
        ensure!(
            data.len() >= 33
                && data.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                && data.ends_with(b"IEND\xaeB\x60\x82"),
            "LIMIT_EXCEEDED"
        );
        Some((
            u32::from_be_bytes(data[16..20].try_into()?) as u64,
            u32::from_be_bytes(data[20..24].try_into()?) as u64,
        ))
    } else {
        ensure!(
            header.get("codec").is_none_or(|v| v == "jpeg") && data.ends_with(&[255, 217]),
            "LIMIT_EXCEEDED"
        );
        dimensions(data)
    };
    ensure!(
        bytes.len() <= 2048
            && data.len() <= limit
            && size.is_some_and(|(w, h)| header["width"] == w
                && header["height"] == h
                && (1..=width).contains(&w)
                && (1..=height).contains(&h))
            && header["payloadBytes"] == data.len(),
        "LIMIT_EXCEEDED"
    );
    let mut frame = (bytes.len() as u32).to_be_bytes().to_vec();
    frame.extend(bytes);
    frame.extend(data);
    Ok(frame)
}
// 拉取式背压：上一帧写完才拉下一帧，慢端不积压历史像素。
#[derive(Default)]
pub(in crate::server) struct Streams {
    next: BTreeMap<String, (Instant, u64)>,
    pending: JoinSet<Result<Frame>>,
}
impl Streams {
    pub fn poll(
        &mut self,
        host: &Rc<Host>,
        subscriptions: &Subscriptions,
        cancel: &tokio_util::sync::CancellationToken,
    ) {
        self.next
            .retain(|key, _| subscriptions.streams().any(|(id, _, _)| key == id));
        if !self.pending.is_empty() {
            return;
        }
        for (subscription, page, stream) in subscriptions.streams() {
            let (next, seq) = self
                .next
                .entry(subscription.into())
                .or_insert((Instant::now(), 0));
            let state = page.snapshot();
            if *next > Instant::now() || state["phase"] != "ready" {
                continue;
            }
            *next = Instant::now()
                + Duration::from_millis(1000_u64.div_ceil(stream["maxFps"].as_u64().unwrap()));
            *seq += 1;
            let seq = *seq;
            let host = host.clone();
            let navigation = subscriptions.navigation(subscription);
            let subscription = subscription.to_string();
            let stream = stream.clone();
            let cancel = cancel.clone();
            self.pending.spawn_local(async move{
                ensure!(!cancel.is_cancelled(), "FORBIDDEN");
                page.current(&host,true)?;
                let fence=state["fence"].clone();
                let reply=host.browsers().deployment()?.request_checked("frame",&fence,&stream,||{
                    // 独立拉帧任务连接到提供方时，父连接可能已撤权。
                    ensure!(!cancel.is_cancelled(), "FORBIDDEN");
                    page.current(&host,true)?;
                    page.validate(&fence)
                }).await?;
                if reply["changed"]==true{
                    ensure!(!page.input_pending.get(),"CONTROL_BUSY");
                    page.refresh(&host,&fence,&reply).await?;
                    anyhow::bail!("STALE_GENERATION")
                }
                if reply["crashed"]==true{page.fail();anyhow::bail!("PROVIDER_LOST")}
                if stream["codec"]=="hybrid" && let Some(nav)=reply.get("navigation") {
                    page.validate(&fence)?;
                    page.current(&host,true)?;
                    navigation.publish(&page.updates,json!({"state":page.snapshot(),"cause":"navigation","streamId":stream["streamId"],"navigation":nav}));
                }
                let data=STANDARD.decode(id_bytes(&reply)?)?;
                let mut header=json!({"v":1,"streamId":stream["streamId"],"subscriptionId":subscription,"fence":fence,"seq":seq,"ptsMs":chrono::Utc::now().timestamp_millis(),"width":reply["width"],"height":reply["height"],"codec":"jpeg","payloadBytes":data.len()});
                if stream["codec"]=="hybrid"{
                    ensure!(reply["viewport"]==*page.viewport.borrow(),"STALE_GENERATION");
                    header["viewport"]=reply["viewport"].clone();
                    header["codec"]=reply["codec"].clone();
                }
                Ok(Frame{bytes:encode(header,&data)?,page,fence,subscription})
            });
        }
    }
    pub async fn next(&mut self) -> Option<Frame> {
        if self.pending.is_empty() {
            return std::future::pending().await;
        }
        self.pending.join_next().await?.ok()?.ok()
    }
}
async fn upload(
    host: &Host,
    project: &str,
    thread: &str,
    method: &str,
    params: &Value,
    result: &Value,
    (w, h): (u64, u64),
) -> Result<Value> {
    let bytes = STANDARD.decode(id_bytes(result)?)?;
    ensure!(
        bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"),
        "CAPTURE_BLOCKED"
    );
    let width = u32::from_be_bytes(bytes[16..20].try_into()?) as u64;
    let height = u32::from_be_bytes(bytes[20..24].try_into()?) as u64;
    let command = &params["arguments"]["parameters"]["command"];
    if method == "item/tool/call"
        && command["method"] == "screenshot"
        && command["fullPage"] == true
    {
        ensure!(
            (1..=4096).contains(&width)
                && (1..=8192).contains(&height)
                && width * height <= 8388608,
            "CAPTURE_BLOCKED"
        );
    } else {
        ensure!(
            (1..=w).contains(&width) && (1..=h).contains(&height),
            "CAPTURE_BLOCKED"
        );
    }
    let service = host
        .slots
        .borrow()
        .get(project)
        .context("STALE_GENERATION")?
        .service
        .clone()
        .context("STALE_GENERATION")?;

    let size = bytes.len();
    let owner = if method == "item/tool/call" {
        Some(areal_protocol::blob::ToolBlobOwner::ByItem {
            turn_id: id(&params["turnId"])?.to_owned(),
            item_id: id(&params["itemId"])?.to_owned(),
            generation: id(&params["hostGeneration"])?.to_owned(),
        })
    } else {
        None
    };
    let blob = crate::server::conversation_media::upload_owned(
        &service,
        thread,
        "image/png",
        bytes,
        owner,
    )
    .await?;
    ensure!(blob["mimeType"] == "image/png", "CAPTURE_BLOCKED");
    let mut value = json!({"captureId":validate_uuid(&result["captureId"])?,"mediaRef":blob["uri"],"mime":"image/png","width":width,"height":height});

    if method == "item/tool/call" {
        value["sizeBytes"] = json!(size);
    }
    Ok(value)
}

pub(super) async fn native_media(
    host: &Host,
    project: &str,
    page: &str,
    params: &Value,
    result: &Value,
) -> Result<Value> {
    let media = upload(
        host,
        project,
        id(&params["threadId"])?,
        "item/tool/call",
        params,
        result,
        (4096, 4096),
    )
    .await?;
    Ok(tool_media(&json!(page), &media))
}

pub(super) fn tool_media(page: &Value, media: &Value) -> Value {
    let text = json!({"pageId":page,"observationId":media["captureId"],"width":media["width"],"height":media["height"]});
    json!({"success":true,"contentItems":[
    {"type":"inputText","text":text.to_string()},
    {"type":"arealMedia","modality":"image","media":{"uri":media["mediaRef"],"mimeType":"image/png","sizeBytes":media["sizeBytes"]}}
    ]})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interactive_capture_is_limited_to_explicit_pick_operations() {
        for (method, params) in [
            ("browser.capture", json!({"mode":"viewport"})),
            ("browser.capture", json!({"mode":"element"})),
            (
                "browser.annotation.command",
                json!({"op":"captureStyleTrialAfter"}),
            ),
        ] {
            let mut explicit = params.clone();
            explicit["userIntent"] = json!(true);
            assert!(
                !request_permissions(method, &params).contains(&Permission::InteractiveCapture)
            );
            let policy = request_permissions(method, &explicit);
            assert!(policy.is_superset(&Permissions::from([
                Permission::Capture,
                Permission::LocalHuman,
                Permission::InteractiveCapture,
            ])));
        }
        let spoof = json!({"mode":"viewport","userIntent":true,"interactiveCapture":true});
        for method in ["frame", "item/tool/call", "browser.select"] {
            assert!(!interactive_request(method, &spoof));
        }
        assert!(!interactive_request(
            "browser.capture",
            &json!({"mode":"region","userIntent":true})
        ));
    }
    #[test]
    fn desktop_png_needs_a_matching_bounded_header() {
        let data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x0f\0\0\0\x08\x70\0\0\0\0IEND\xaeB\x60\x82";
        let mut header =
            json!({"width":3840,"height":2160,"codec":"png","payloadBytes":data.len()});
        assert!(encode(header.clone(), data).is_err());
        header["viewport"] = json!({"width":1920,"height":1080,"scale":2});
        assert!(encode(header.clone(), data).is_ok());
        header["height"] = json!(2159);
        assert!(encode(header, data).is_err());
    }
    #[test]
    fn browser_frame_budget() {
        let data = [255, 216, 255, 192, 0, 7, 8, 4, 56, 7, 128, 255, 217];
        let h = json!({"payloadBytes":data.len(),"width":1920,"height":1080});
        let v = encode(h.clone(), &data).unwrap();
        assert_eq!(
            v.len(),
            4 + u32::from_be_bytes(v[..4].try_into().unwrap()) as usize + data.len()
        );
        for (key, val) in [
            ("width", json!(1921)),
            ("height", json!(1081)),
            ("payloadBytes", json!(5)),
            ("extra", json!("x".repeat(2048))),
        ] {
            let mut bad = h.clone();
            bad[key] = val;
            assert!(encode(bad, &data).is_err());
        }
        let mut oversized = data.to_vec();
        oversized.resize(524289, 255);
        oversized[524288] = 217;
        let mut h = h;
        h["payloadBytes"] = json!(oversized.len());
        assert!(encode(h, &oversized).is_err());
    }
}
