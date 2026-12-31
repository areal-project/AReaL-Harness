// 合并后的集成测试单入口，避免每个测试文件单独链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`。

mod acp_conformance;
mod config;
mod host_lifecycle;
#[path = "../../../core/host/tests/host_boundary/operations.rs"]
mod operations;
mod os_lifecycle;
mod shared_models;
