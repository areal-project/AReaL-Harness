//! A holder is claimed once, on AppKit's thread. The Host port never comes
//! from page JS or a renderer-supplied URL.
#[cfg(target_os = "macos")]
use areal_browser_webkit as wk;
use serde::Deserialize;
use std::ffi::CString;

const LIMIT: usize = 4 << 20;
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Store {
    PersistentShared,
    Ephemeral,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    slot_token: String,
    view_gen: u64,
    #[serde(rename = "storePolicy")]
    _store_policy: Store,
    #[serde(rename = "inspectable")]
    _inspectable: bool,
}

fn valid_token(token: &str) -> bool {
    token.strip_prefix("areal.browser.slot.").is_some_and(|id| {
        (1..=96).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn register(raw: String) -> Result<(), String> {
    if raw.len() > 512 {
        return Err("Invalid slot".into());
    }
    let cfg: Registration = super::parse(&raw)?;
    if !valid_token(&cfg.slot_token) || cfg.view_gen == 0 {
        return Err("Invalid slot".into());
    }
    #[cfg(target_os = "macos")]
    {
        let raw = CString::new(raw).map_err(|_| "Invalid slot")?;
        // SAFETY: register copies the validated JSON synchronously.
        match unsafe { wk::areal_browser_register(raw.as_ptr()) } {
            1 => return Ok(()),
            0 => return Err("Duplicate slot".into()),
            _ => {}
        }
    }
    Err("UNSUPPORTED_PLATFORM".into())
}

pub fn release(token: String, generation: f64) {
    #[cfg(target_os = "macos")]
    if let Ok(token) = CString::new(token) {
        // SAFETY: copied synchronously and matched against the original generation.
        unsafe { wk::areal_browser_release(token.as_ptr(), generation as u64) }
    }
}

pub fn host_port(port: u16) {
    #[cfg(target_os = "macos")]
    // SAFETY: the bridge enqueues the value on the AppKit queue.
    unsafe {
        wk::areal_browser_port(port)
    }
}

fn validate(raw: &str) -> Result<(), String> {
    if raw.len() > LIMIT {
        return Err("Request too large".into());
    }
    let v: serde_json::Value = super::parse(raw)?;
    let string = |k: &str| v[k].as_str().unwrap_or_default();
    let valid = valid_token(string("slotToken"))
        && (1..=128).contains(&string("requestId").len())
        && v["expectedViewGen"].as_u64().is_some_and(|n| n > 0)
        && v["timeoutMs"]
            .as_u64()
            .is_some_and(|n| (1..=30_000).contains(&n))
        && match string("op") {
            "state" | "reload" | "stop" | "back" | "forward" | "inspect" | "external" => true,
            "navigate" => (1..=4096).contains(&string("url").len()),
            "park" => v["hidden"].is_boolean(),
            "dialog" => v["accept"].is_boolean() && v["text"].is_string(),
            "clearSiteData" => matches!(string("scope"), "domain" | "all"),
            "importChromeCookies" => {
                v["expectedDocEpoch"].is_u64()
                    && (1..=4096).contains(&string("expectedOrigin").len())
                    && v.as_object().is_some_and(|obj| {
                        obj.keys().all(|k| {
                            matches!(
                                k.as_str(),
                                "slotToken"
                                    | "requestId"
                                    | "expectedViewGen"
                                    | "timeoutMs"
                                    | "op"
                                    | "expectedDocEpoch"
                                    | "expectedOrigin"
                            )
                        })
                    })
            }
            "agent" => {
                let cmd = &v["command"];
                cmd["docEpoch"].is_u64()
                    && cmd["origin"].is_string()
                    && matches!(
                        cmd["op"].as_str(),
                        Some("pick" | "capture" | "observe" | "navigate" | "act" | "wait")
                    )
                    && (cmd["op"] != "navigate"
                        || cmd["url"].as_str().is_some_and(|url| url.len() <= 4096))
            }
            "evaluate" => v["script"].is_string(),
            "takeSnapshot" => {
                v["afterScreenUpdates"].is_boolean()
                    && (v.get("rect").is_none()
                        || ["x", "y", "width", "height"].iter().all(|k| {
                            v["rect"][k]
                                .as_f64()
                                .is_some_and(|x| (0.0..=16384.0).contains(&x))
                        }))
            }
            _ => false,
        };
    valid
        .then_some(())
        .ok_or_else(|| "Invalid browser command".into())
}

pub async fn command(raw: String) -> Result<String, String> {
    validate(&raw)?;
    #[cfg(target_os = "macos")]
    {
        use futures_channel::oneshot::{self, Sender};
        use std::ffi::{CStr, c_char, c_void};
        extern "C" fn finish(ctx: *mut c_void, raw: *const c_char) {
            // SAFETY: Slot.m owns this one-shot until reply, cancellation or timeout.
            // Late WebKit replies never call back into Rust a second time.
            let sender = unsafe { Box::from_raw(ctx.cast::<Sender<String>>()) };
            let value = unsafe { CStr::from_ptr(raw) }
                .to_string_lossy()
                .into_owned();
            let _ = sender.send(value);
        }
        let request = CString::new(raw).map_err(|_| "Invalid browser command")?;
        let (tx, rx) = oneshot::channel::<String>();
        // SAFETY: input is copied before return. Only finish reclaims tx.
        unsafe {
            wk::areal_browser_command(request.as_ptr(), Box::into_raw(Box::new(tx)).cast(), finish)
        }
        rx.await.map_err(|_| "CANCELLED".into())
    }
    #[cfg(not(target_os = "macos"))]
    Err("UNSUPPORTED_PLATFORM".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_slot_and_commands() {
        assert!(register("{}".into()).is_err());
        assert!(!valid_token("areal.browser.slot."));
        let mut req = serde_json::json!({"slotToken":"areal.browser.slot.a","expectedViewGen":1,"requestId":"r","timeoutMs":3000,"op":"clearSiteData","scope":"domain"});
        assert!(validate(&req.to_string()).is_ok());
        for (key, value) in [
            ("scope", "cookies"),
            ("op", "loadHTMLString"),
            ("requestId", ""),
        ] {
            let mut invalid = req.clone();
            invalid[key] = value.into();
            assert!(validate(&invalid.to_string()).is_err());
        }
        req["expectedViewGen"] = 0.into();
        assert!(validate(&req.to_string()).is_err());

        // importChromeCookies is user-toolbar-only, requires displayed
        // (expectedDocEpoch, expectedOrigin) consent binding, accepts no
        // path/secret overrides, and can never be invoked through the agent
        // command channel.
        let import_req = serde_json::json!({
            "slotToken": "areal.browser.slot.a",
            "expectedViewGen": 1,
            "requestId": "imp-1",
            "timeoutMs": 30_000,
            "op": "importChromeCookies",
            "expectedDocEpoch": 3,
            "expectedOrigin": "https://example.com"
        });
        assert!(validate(&import_req.to_string()).is_ok());

        let mut missing_epoch = import_req.clone();
        missing_epoch
            .as_object_mut()
            .unwrap()
            .remove("expectedDocEpoch");
        assert!(validate(&missing_epoch.to_string()).is_err());

        let mut missing_origin = import_req.clone();
        missing_origin
            .as_object_mut()
            .unwrap()
            .remove("expectedOrigin");
        assert!(validate(&missing_origin.to_string()).is_err());

        let mut empty_origin = import_req.clone();
        empty_origin["expectedOrigin"] = "".into();
        assert!(validate(&empty_origin.to_string()).is_err());

        let mut with_extra = import_req.clone();
        with_extra["sourceDbPath"] = "/tmp/fake".into();
        assert!(validate(&with_extra.to_string()).is_err());

        let agent_import = serde_json::json!({
            "slotToken": "areal.browser.slot.a",
            "expectedViewGen": 1,
            "requestId": "imp-2",
            "timeoutMs": 10_000,
            "op": "agent",
            "command": { "op": "importChromeCookies", "docEpoch": 1, "origin": "https://example.com" }
        });
        assert!(validate(&agent_import.to_string()).is_err());
    }
}
