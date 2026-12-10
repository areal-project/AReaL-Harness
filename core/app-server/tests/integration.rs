// 合并后的集成测试单入口，避免每个测试文件单独链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`（需要独立进程或被 Makefile 单独点名的除外）。

mod bounded_history;
mod browser_attach;
mod contracts;
mod delegation;
mod dynamic_tools;
mod fork;
mod fork_edges;
mod fork_replay;
mod main_unarchive;
mod side_access;
mod side_executable;
mod side_history_recovery;
mod workgroups;
