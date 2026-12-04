// 合并后的集成测试单入口，避免每个测试文件单独链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`。

#[path = "../../../tests/support/proxy.rs"]
mod proxy_support;

mod client;
mod concurrency;
mod github;
mod mrtr;
mod oauth;
#[cfg(unix)]
mod optional;
mod plugin;
mod portable_auth;
mod proxy;
mod substrate;
