// 合并后的集成测试单入口，避免每个测试文件单独链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`。

mod filesystem;
mod import;
mod interrupted_opens;
mod search;
