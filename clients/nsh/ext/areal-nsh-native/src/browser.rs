//! 先核对帧预算与订阅，再交给 macOS 图像解码器。解码不占用 socket 读循环。
use serde_json::Value;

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
    if data.len() > 524288
        || h["payloadBytes"] != data.len()
        || h["v"] != 1
        || h["codec"] != "jpeg"
        || h["streamId"].as_str()?.is_empty()
        || h["streamId"] != sub["stream"]["streamId"]
        || h["subscriptionId"].as_str()?.is_empty()
        || h["subscriptionId"] != sub["subscriptionId"]
        || sub["state"]["phase"] != "ready"
        || !h["fence"].is_object()
        || h["fence"] != sub["state"]["fence"]
        || h["ptsMs"].as_u64()? > max
        || seq > max
        || !(1..=1920).contains(&w)
        || !(1..=1080).contains(&height)
        || !data.ends_with(&[255, 217])
        || dimensions(data) != Some((w, height))
    {
        return None;
    }
    if seq <= last {
        return Some("stale".into());
    }
    pixels(data, w, height).then(|| h.to_string())
}

pub async fn frame(bytes: Vec<u8>, subscription: String, last: f64) -> Option<String> {
    if bytes.len() > 4 + 2048 + 524288 {
        return None;
    }
    let sub: Value = serde_json::from_str(&subscription).ok()?;
    let (tx, rx) = futures_channel::oneshot::channel();
    std::thread::Builder::new()
        .spawn(move || {
            let _ = tx.send(decode(&bytes, &sub, last as u64));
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
        let mut huge = jpeg;
        huge.resize(524289, 0);
        huge.extend([255, 217]);
        bad = header;
        bad["payloadBytes"] = json!(huge.len());
        assert!(decode(&packet(&bad, &huge), &sub, 0).is_none());
    }
}
