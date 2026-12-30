fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/Slot.m");
        cc::Build::new()
            .file("src/Slot.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("areal_browser");
        for name in ["AppKit", "WebKit"] {
            println!("cargo:rustc-link-lib=framework={name}");
        }
    }
}
