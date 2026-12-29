//! 协商前只允许覆盖已知的检测参数。显式配置时要求完整回显，防止服务静默忽略覆盖。

use super::Outcome;
use serde_json::{Value, json};

const BAD: &str = "BAD_TURN_SETTINGS";
const BAD_PROFILE: &str = "BAD_TURN_ONSET_PROFILE";
const FULL_FIELDS: usize = 20;

fn onset(name: &str) -> Outcome<Value> {
    match name {
        "0.925" => Ok(json!(0.925)),
        "0.90" => Ok(json!(0.90)),
        "0.85" => Ok(json!(0.85)),
        "0.80" => Ok(json!(0.80)),
        "off" => Ok(Value::Null),
        _ => Err(BAD_PROFILE),
    }
}

pub(super) fn check_profile(profile: Option<&str>, settings: Option<&Value>) -> Outcome<()> {
    if let Some(name) = profile {
        if settings.and_then(|v| v.get("sm_onset_threshold")).is_some() {
            return Err(BAD_PROFILE);
        }
        if name != "compare" {
            onset(name)?;
        }
    }
    Ok(())
}

pub(super) fn requested(mut settings: Value) -> Outcome<Value> {
    let values = settings.as_object_mut().ok_or(BAD)?;
    if let Some(extent) = values.remove("endpoint_latency_extent") {
        let factor = match extent.as_str() {
            Some("1") => 3.0,
            Some("2") => 0.95,
            Some("3") => 0.25,
            Some("4") => 0.15,
            Some("5") => 0.1,
            _ => return Err(BAD),
        };
        if values.insert("hill_c".into(), json!(factor)).is_some() {
            return Err(BAD);
        }
    }
    if let Some(duration) = values.remove("max_current_audio_buffer_second")
        && values
            .insert("max_speech_duration_s".into(), duration)
            .is_some()
    {
        return Err(BAD);
    }
    normalize(settings, false)
}

fn normalize(mut input: Value, from_wire: bool) -> Outcome<Value> {
    let values = input.as_object_mut().ok_or(BAD)?;
    if from_wire && values.len() != FULL_FIELDS {
        return Err(BAD);
    }
    for (key, value) in values {
        let valid = match key.as_str() {
            "k_user" | "direct_idle_k" => matches!(value.as_u64(), Some(1..=375)),
            "k_max" | "hangover" | "sp_min" => matches!(value.as_u64(), Some(0..=375)),
            "pre_roll_chunks" => matches!(value.as_u64(), Some(0..=32)),
            "idle_reset_ms" => value
                .as_u64()
                .is_some_and(|v| v <= 3_600_000 && v % 160 == 0),
            "idle_reset_interval_ms" => matches!(value.as_u64(), Some(0..=3_600_000)),
            "use_transd"
            | "gate_rare_classes_on_transition"
            | "dedup_overlapping_segments"
            | "preinfer" => value.is_boolean(),
            "backchannel_role" => matches!(
                value.as_str(),
                Some("bot" | "user" | "depend_on_system_speak")
            ),
            "sm_onset_threshold" | "listening_onset_threshold"
                if value.is_null() || (from_wire && value.as_str() == Some("off")) =>
            {
                *value = Value::Null;
                true
            }
            "sm_onset_threshold"
            | "listening_onset_threshold"
            | "recipient_barge"
            | "tail_tau"
            | "trans_tau"
            | "hill_c"
            | "max_speech_duration_s" => {
                // JSON 整数和小数均可表示阈值，帧数等整数参数仍需严格校验类型。
                let n = value.as_f64().ok_or(BAD)?;
                *value = json!(n);
                match key.as_str() {
                    "hill_c" => n > 0.0 && n <= 100.0,
                    "max_speech_duration_s" => (0.16..=60.0).contains(&n),
                    _ => (0.0..=1.0).contains(&n),
                }
            }
            _ => false,
        };
        if !valid {
            return Err(BAD);
        }
    }
    Ok(input)
}

pub(super) fn to_wire(settings: &Value) -> Value {
    let mut result = settings.clone();
    for key in ["sm_onset_threshold", "listening_onset_threshold"] {
        if result.get(key).is_some_and(Value::is_null) {
            result[key] = json!("off");
        }
    }
    result
}

pub(super) fn confirm(
    transcription: &Value,
    requested: Option<&Value>,
    profile: Option<&str>,
) -> Outcome<Option<Value>> {
    let selected = if let Some(name) = profile {
        let actual = transcription["_x_onset_selected"]
            .as_str()
            .ok_or(BAD_PROFILE)?;
        if transcription["_x_onset_profile"] != name || (name != "compare" && actual != name) {
            return Err(BAD_PROFILE);
        }
        Some(onset(actual)?)
    } else {
        None
    };
    let Some(requested) = requested else {
        return Ok(None);
    };
    let actual = normalize(transcription["_x_turn_settings"].clone(), true)?;
    for (key, expected) in requested.as_object().ok_or(BAD)? {
        if actual.get(key) != Some(expected) {
            return Err("TURN_SETTINGS_MISMATCH");
        }
    }
    if selected.is_some_and(|value| value != actual["sm_onset_threshold"]) {
        return Err(BAD_PROFILE);
    }
    Ok(Some(actual))
}
