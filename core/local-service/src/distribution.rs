//! macOS 独立签名浏览器介质的文件契约。安装器和离线封存只接受已知的发行目录。
pub const BROWSER_ARCHIVE_ROOT: &str = "AReaL Browser Runtime.app";
pub const BROWSER_ASSETS: &str = "Contents/Resources/areal-browser";
pub const CHROMIUM_ROOT: &str = "Browser.app";
pub const CHROMIUM_ENTRY: &str = "Browser.app/Contents/MacOS/Google Chrome for Testing";
pub const REQUIRED_FILES: [&str; 7] = [
    "Contents/Info.plist",
    "Contents/MacOS/Runtime",
    "Contents/Resources/areal-browser/package.json",
    "Contents/Resources/areal-browser/manifest.json",
    "Contents/Resources/areal-browser/versions.json",
    "Contents/Resources/areal-browser/playwright-core/package.json",
    "Contents/Resources/areal-browser/playwright-core/index.js",
];

pub fn browser_helper(path: &str) -> bool {
    path.starts_with("Contents/Resources/areal-browser/Browser.app/Contents/Frameworks/")
        && path.contains("/Helpers/")
        && path.contains(".app/Contents/MacOS/")
}

pub fn archived_runtime_digest<'a>(parts: &[&'a str]) -> Option<&'a str> {
    match parts {
        ["runtime", "bundles", id, "AReaL Harness GUI.app"]
        | [
            "runtime",
            "browser",
            "darwin-arm64",
            id,
            BROWSER_ARCHIVE_ROOT,
        ] => Some(id),
        _ => None,
    }
}
