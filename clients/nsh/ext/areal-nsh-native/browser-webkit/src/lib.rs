//! The platform discovers ARealBrowserSlot via the Objective-C runtime.
//! The extension owns the sole linked copy of these symbols.
#![cfg(target_os = "macos")]
use std::ffi::{c_char, c_void};
pub type Completion = extern "C" fn(*mut c_void, *const c_char);
unsafe extern "C" {
    pub fn areal_browser_register(config: *const c_char) -> i32;
    pub fn areal_browser_release(token: *const c_char, generation: u64);
    pub fn areal_browser_port(port: u16);
    pub fn areal_browser_command(raw: *const c_char, context: *mut c_void, done: Completion);
}
