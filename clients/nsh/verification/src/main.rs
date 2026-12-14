use nsh_engine::{Bundle, EngineConfig};
use nsh_testing::Headless;
use std::{env, fs, path::PathBuf, time::Duration};

fn main() -> Result<(), String> {
    let bundle_dir = PathBuf::from(env::args_os().nth(1).ok_or("missing NSH bundle")?);
    let read = |file| fs::read_to_string(bundle_dir.join(file)).map_err(|e| e.to_string());
    let bundle = Bundle::source(read("bundle.js")?)
        .with_capabilities_json(Some(&read("capabilities.json")?))?;
    let mut config = EngineConfig::new(bundle);
    config.ui_sets = vec![
        nsh_base::registry(),
        nsh_longbridge::__nsh_native_module(),
        nsh_icon::__nsh_native_module(),
        nsh_icon_lucide::__nsh_native_module(),
        areal_nsh_native::__nsh_native_module(),
    ];
    let mut app = Headless::start(config).map_err(|e| e.to_string())?;
    let expected = env::args().nth(2).ok_or("missing expected text")?;
    if let Some(marker) = env::var_os("NSH_PAIR_MARKER") {
        app.wait_until("pairing", Duration::from_secs(8), |screen| {
            screen
                .texts()
                .iter()
                .any(|text| text.contains("areal host web approve "))
        })?;
        for line in app.screen().texts() {
            if let Some((_, rest)) = line.split_once("areal host web approve ") {
                fs::write(
                    &marker,
                    rest.split_whitespace().next().ok_or("missing request")?,
                )
                .map_err(|e| e.to_string())?;
            }
        }
        app.wait_for_within(&expected, Duration::from_secs(18))?;
        fs::write(&marker, "connected").map_err(|e| e.to_string())?;
        app.wait_for_gone(&expected, Duration::from_secs(45))?;
    }
    if expected == "Browser verified" {
        for stage in ["Revoke pixels", "Pixels cleared", &expected] {
            app.wait_until(stage, Duration::from_secs(30), |screen| {
                screen
                    .texts()
                    .iter()
                    .any(|line| line == &stage || line.starts_with("Browser failed"))
            })?;
            if app
                .screen()
                .texts()
                .iter()
                .any(|line| line.starts_with("Browser failed"))
            {
                break;
            }
            println!("{stage}");
        }
        for line in app.screen().texts() {
            if line.starts_with("Browser failed") {
                return Err(line.to_string());
            }
        }
    }
    app.wait_for_within(&expected, Duration::from_secs(40))?;
    println!("NSH headless observed {expected}");
    Ok(())
}
