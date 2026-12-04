// 重型并发/子进程/长超时敏感集成测试的独立单入口，与 integration.rs 串行运行，避免单进程满核调度超时。

#[path = "../../../tests/support/proxy.rs"]
mod proxy;

mod agents;
mod delegation;
mod model_proxy;
mod tool_call_stream;
mod watchdog;
mod workgroup_service;
