fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/Slot.m");
        println!("cargo:rerun-if-changed=src/CookieImport.h");
        println!("cargo:rerun-if-changed=src/CookieImport.m");
        println!("cargo:rerun-if-changed=src/PublicSuffixTable.h");
        println!("cargo:rerun-if-changed=src/World.h");
        println!("cargo:rerun-if-changed=src/Agent.h");
        cc::Build::new()
            .file("src/Slot.m")
            .file("src/CookieImport.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("areal_browser");
        for name in ["AppKit", "WebKit", "CoreGraphics", "Security"] {
            println!("cargo:rustc-link-lib=framework={name}");
        }
        println!("cargo:rustc-link-lib=sqlite3");
    }
}
