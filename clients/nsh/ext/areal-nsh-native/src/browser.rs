//! 先核对帧预算与订阅，再解码 JPEG 或 PNG。解码不占用 socket 读循环。
use serde_json::Value;
use std::sync::{
    OnceLock,
    mpsc::{SyncSender, sync_channel},
};

const HYBRID_LIMIT: usize = 8 * 1024 * 1024;

fn png_decoder(bytes: &[u8]) -> png::Decoder<std::io::Cursor<&[u8]>> {
    let mut decoder = png::Decoder::new_with_limits(
        std::io::Cursor::new(bytes),
        png::Limits {
            bytes: HYBRID_LIMIT,
        },
    );
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder
}

fn png_pixels(bytes: &[u8], width: u64, height: u64) -> Option<()> {
    // 先核对 IHDR，再分配像素。拒绝动画、多帧、截断和校验失败。
    if !bytes.ends_with(b"\0\0\0\0IEND\xaeB`\x82") {
        return None;
    }
    let mut reader = png_decoder(bytes).read_info().ok()?;
    let info = reader.info();
    if info.animation_control.is_some()
        || u64::from(info.width) != width
        || u64::from(info.height) != height
        || info.bit_depth != png::BitDepth::Eight
    {
        return None;
    }
    let mut buf = vec![0; reader.output_buffer_size()?];
    reader.next_frame(&mut buf).ok()?;
    reader.finish().ok()
}

fn dimensions(mut b: &[u8]) -> Option<(u64, u64)> {
    b = b.strip_prefix(&[255, 216])?;
    while let [255, marker, hi, lo, rest @ ..] = b {
        let n = usize::from(u16::from_be_bytes([*hi, *lo])).checked_sub(2)?;
        let data = rest.get(..n)?;
        if matches!(marker, 0xc0..=0xc2) {
            return Some((
                u16::from_be_bytes(data.get(3..5)?.try_into().ok()?).into(),
                u16::from_be_bytes(data.get(1..3)?.try_into().ok()?).into(),
            ));
        }
        if *marker == 0xda {
            return None;
        }
        b = &rest[n..];
    }
    None
}

fn pixels(bytes: &[u8], width: u64, height: u64) -> bool {
    use core_foundation::{
        base::{CFRelease, TCFType},
        data::CFData,
    };
    use std::ffi::c_void;
    type Ref = *const c_void;
    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        fn CGImageSourceCreateWithData(data: Ref, options: Ref) -> Ref;
        fn CGImageSourceCreateImageAtIndex(source: Ref, index: usize, options: Ref) -> Ref;
        fn CGImageSourceGetStatusAtIndex(source: Ref, index: usize) -> i32;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGImageGetWidth(image: Ref) -> usize;
        fn CGImageGetHeight(image: Ref) -> usize;
        fn CGImageGetDataProvider(image: Ref) -> Ref;
        fn CGDataProviderCopyData(provider: Ref) -> Ref;
    }
    let data = CFData::from_buffer(bytes);
    // SAFETY: CFData 在整个调用期间存活。每个 Create/Copy 对应一次释放，Get 返回借用。
    unsafe {
        let source = CGImageSourceCreateWithData(data.as_CFTypeRef(), std::ptr::null());
        if source.is_null() {
            return false;
        }
        let image = CGImageSourceCreateImageAtIndex(source, 0, std::ptr::null());
        let mut valid = false;
        if !image.is_null() {
            let provider = CGImageGetDataProvider(image);
            if !provider.is_null()
                && CGImageGetWidth(image) as u64 == width
                && CGImageGetHeight(image) as u64 == height
            {
                let decoded = CGDataProviderCopyData(provider);
                if !decoded.is_null() {
                    valid = CGImageSourceGetStatusAtIndex(source, 0) == 0;
                    CFRelease(decoded);
                }
            }
            CFRelease(image);
        }
        CFRelease(source);
        valid
    }
}

fn decode(bytes: &[u8], sub: &Value, last: u64) -> Option<String> {
    let n = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    if !(1..=2048).contains(&n) {
        return None;
    }
    let h: Value = serde_json::from_slice(bytes.get(4..4 + n)?).ok()?;
    let data = bytes.get(4 + n..)?;
    let w = h["width"].as_u64()?;
    let height = h["height"].as_u64()?;
    let seq = h["seq"].as_u64()?;
    let max = 9007199254740991;
    let hybrid = sub["stream"]["codec"] == "hybrid";
    let (max_w, max_h, limit) = if hybrid {
        let viewport = &h["viewport"];
        if !(1..=1920).contains(&viewport["width"].as_u64()?)
            || !(1..=1080).contains(&viewport["height"].as_u64()?)
            || !matches!(viewport["scale"].as_u64()?, 1 | 2)
        {
            return None;
        }
        (3840, 2160, HYBRID_LIMIT)
    } else {
        if h["codec"] != "jpeg" || h.get("viewport").is_some() {
            return None;
        }
        (1920, 1080, 524288)
    };
    if data.len() > limit
        || h["payloadBytes"] != data.len()
        || h["v"] != 1
        || h["streamId"].as_str()?.is_empty()
        || h["streamId"] != sub["stream"]["streamId"]
        || h["subscriptionId"].as_str()?.is_empty()
        || h["subscriptionId"] != sub["subscriptionId"]
        || sub["state"]["phase"] != "ready"
        || !h["fence"].is_object()
        || h["fence"] != sub["state"]["fence"]
        || h["ptsMs"].as_u64()? > max
        || seq > max
        || !(1..=max_w).contains(&w)
        || !(1..=max_h).contains(&height)
    {
        return None;
    }
    let png = match h["codec"].as_str()? {
        "png" if hybrid => true,
        "jpeg" if data.ends_with(&[255, 217]) && dimensions(data) == Some((w, height)) => false,
        _ => return None,
    };
    if seq <= last {
        return Some("stale".into());
    }
    if png {
        png_pixels(data, w, height)?;
    } else if !pixels(data, w, height) {
        return None;
    }
    Some(h.to_string())
}

fn valid_last(last: f64) -> Option<u64> {
    if last.is_finite() && last >= 0.0 && last.fract() == 0.0 && last <= 9_007_199_254_740_991.0 {
        Some(last as u64)
    } else {
        None
    }
}

struct DecodeJob {
    bytes: Vec<u8>,
    subscription: String,
    last: u64,
    result: futures_channel::oneshot::Sender<Option<String>>,
}

// 只保留一个等待槽。解码跟不上时丢帧，避免积压像素或阻塞 socket。
fn decoder_worker() -> Option<&'static SyncSender<DecodeJob>> {
    static WORKER: OnceLock<Option<SyncSender<DecodeJob>>> = OnceLock::new();
    WORKER
        .get_or_init(|| {
            // AppKit 按每个 blob URL 缓存解码图像。撤销 URL 只释放源数据，桌面默认
            // 预算仍可留下 256 MiB 像素。仅收紧可回收缓存，显示中的图像由租约保护。
            let budget = nsh_core::image::budget();
            budget.set_limit(budget.limit().min(24 * 1024 * 1024));
            let (tx, rx) = sync_channel::<DecodeJob>(1);
            std::thread::Builder::new()
                .name("areal-nsh-frame-decoder".into())
                .spawn(move || {
                    while let Ok(job) = rx.recv() {
                        let subscription = serde_json::from_str(&job.subscription).ok();
                        let result =
                            subscription.and_then(|sub| decode(&job.bytes, &sub, job.last));
                        let _ = job.result.send(result);
                    }
                })
                .ok()?;
            Some(tx)
        })
        .as_ref()
}

pub async fn frame(bytes: Vec<u8>, subscription: String, last: f64) -> Option<String> {
    if bytes.len() > 4 + 2048 + HYBRID_LIMIT {
        return None;
    }
    let last = valid_last(last)?;
    let (tx, rx) = futures_channel::oneshot::channel();
    decoder_worker()?
        .try_send(DecodeJob {
            bytes,
            subscription,
            last,
            result: tx,
        })
        .ok()?;
    rx.await.ok()?
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use serde_json::json;

    #[test]
    fn live_frames_evict_retired_retina_images() {
        use nsh_core::image::{MemoryCache, budget};
        let _worker = decoder_worker().unwrap();
        let images = MemoryCache::new(budget());
        let mut visible = None;
        let bytes = 840 * 1456 * 4;
        for seq in 0..120 {
            visible = Some(images.insert(seq, seq, bytes));
        }
        assert!(images.contains(&119));
        assert!(
            !images.contains(&110),
            "retired frame still cached: {} bytes",
            images.cost()
        );
        assert!(images.cost() <= 24 * 1024 * 1024);
        drop(visible);
    }

    #[test]
    fn invalid_last_values_fail_closed() {
        for value in [-1.0, f64::NAN, f64::INFINITY, 1.5, 9007199254740992.0] {
            assert!(valid_last(value).is_none(), "{value:?}");
        }
        assert_eq!(valid_last(0.0), Some(0));
        assert_eq!(valid_last(9007199254740991.0), Some(9007199254740991));
    }
    #[test]
    fn browser_frame_binds_pixels_to_subscription() {
        let jpeg=STANDARD.decode("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z").unwrap();
        let sub = json!({"stream":{"streamId":"s"},"subscriptionId":"a","state":{"phase":"ready","fence":{"controlEpoch":2}}});
        let header = json!({"v":1,"codec":"jpeg","width":2,"height":2,"seq":1,"ptsMs":0,"streamId":"s","subscriptionId":"a","fence":{"controlEpoch":2},"payloadBytes":jpeg.len()});
        let packet = |h: &Value, bytes: &[u8]| {
            let raw = h.to_string();
            [&(raw.len() as u32).to_be_bytes()[..], raw.as_bytes(), bytes].concat()
        };
        let ok = packet(&header, &jpeg);
        assert_eq!(decode(&ok, &sub, 0), Some(header.to_string()));
        assert_eq!(decode(&ok, &sub, 1).as_deref(), Some("stale"));
        for i in 0..ok.len() {
            assert!(decode(&ok[..i], &sub, 0).is_none());
        }
        for (key, value) in [
            ("streamId", json!("x")),
            ("subscriptionId", json!("x")),
            ("fence", json!({})),
            ("width", json!(3)),
            ("height", json!(1081)),
            ("seq", json!(-1)),
            ("ptsMs", json!(-1)),
            ("payloadBytes", json!(0)),
        ] {
            let mut bad = header.clone();
            bad[key] = value;
            assert!(decode(&packet(&bad, &jpeg), &sub, 0).is_none());
        }
        let mut bad = header.clone();
        bad["padding"] = json!("x".repeat(2048));
        assert!(decode(&packet(&bad, &jpeg), &sub, 0).is_none());
        let mut hybrid = sub.clone();
        hybrid["stream"]["codec"] = json!("hybrid");
        let mut scaled = header.clone();
        scaled["viewport"] = json!({"width":1,"height":1,"scale":2});
        assert_eq!(
            decode(&packet(&scaled, &jpeg), &hybrid, 0),
            Some(scaled.to_string())
        );
        assert!(decode(&ok, &hybrid, 0).is_none());
        let mut huge = jpeg;
        huge.resize(524289, 0);
        huge.extend([255, 217]);
        bad = header;
        bad["payloadBytes"] = json!(huge.len());
        assert!(decode(&packet(&bad, &huge), &sub, 0).is_none());
    }

    #[test]
    fn hybrid_png_4k_checks_payload_pixels_and_css_viewport() {
        let mut png = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png, 3840, 2160);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_color(png::ColorType::Grayscale);
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&vec![0; 3840 * 2160])
                .unwrap();
        }
        let sub = json!({"stream":{"codec":"hybrid","streamId":"s","maxFps":60},"subscriptionId":"a","state":{"phase":"ready","fence":{"controlEpoch":2}}});
        let header = json!({"v":1,"codec":"png","viewport":{"width":1920,"height":1080,"scale":2},"width":3840,"height":2160,"seq":1,"ptsMs":0,"streamId":"s","subscriptionId":"a","fence":{"controlEpoch":2},"payloadBytes":png.len()});
        let check = |mut h: Value, bytes: &[u8]| {
            h["payloadBytes"] = json!(bytes.len());
            let raw = h.to_string();
            let packet = [&(raw.len() as u32).to_be_bytes()[..], raw.as_bytes(), bytes].concat();
            decode(&packet, &sub, 0)
        };
        assert_eq!(check(header.clone(), &png), Some(header.to_string()));
        for (key, v) in [
            ("width", json!(3841)),
            ("height", json!(2161)),
            ("width", json!(3839)),
            ("codec", json!("jpeg")),
            ("viewport", json!({"width":1920,"height":1080,"scale":3})),
        ] {
            let mut bad = header.clone();
            bad[key] = v;
            assert!(check(bad, &png).is_none());
        }
        assert!(check(header.clone(), &png[..png.len() - 1]).is_none());
        png[48] ^= 1;
        assert!(check(header.clone(), &png).is_none());
        assert!(check(header, &vec![0; HYBRID_LIMIT + 1]).is_none());
    }

    #[test]
    fn png_compressed_text_chunk_is_ignored_under_decoder_limits() {
        let mut png = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png, 1, 1);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_color(png::ColorType::Grayscale);
            encoder
                .add_ztxt_chunk("note".into(), "A".repeat(4 * 1024 * 1024))
                .unwrap();
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&[0])
                .unwrap();
        }
        let plain = png::Decoder::new(std::io::Cursor::new(&png))
            .read_info()
            .unwrap();
        assert_eq!(plain.info().compressed_latin1_text.len(), 1);
        let guarded = png_decoder(&png).read_info().unwrap();
        assert!(guarded.info().compressed_latin1_text.is_empty());
        assert!(png_pixels(&png, 1, 1).is_some());
    }
}
