// 合并后的集成测试单入口，避免每个测试文件单独链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`。

mod component_support;
mod configuration;
mod development;
mod ecosystem;
mod hook_sources;
mod hooks;
mod remote;
mod snapshot;
mod store;
mod templates;
