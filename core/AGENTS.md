# Core、项目服务与 Host

- [Core](../docs/api/core.md) 持有项目执行与回执，[项目服务](../docs/api/local-service.md) 监督进程和锁，[Host](../docs/api/host.md) 负责跨项目业务。分层验证旧数据、失败和恢复，再核对调用方结果。
- 改 `host/src/gateway/control.rs` 或 `host/src/remote_commands.rs` 的命令和回执字段，按根指引同步 [Host schema](../schemas/areal-host-protocol-v1.json) 与生成物。
- 改 `service_run.rs`、`stop.json`、`host.lock` 先查[后台生命周期](../docs/design/backend-lifecycle.md)。自动回收须在准入门内复核零需求，停机受理后仍要查旧进程和租约。独立启动、换代和凭据见 [ADR 0018](../docs/adr/0018-detached-host-and-unified-vault.md)。
- 副作用须先持久准入。按原主体、项目、操作和代际查回执，禁止旧代写新状态。缺证据仅标记对应记录 `UNKNOWN`，保留其余历史和回执读取。重载时回合失败不能证明工具未执行，见[安全边界](../SECURITY.md#中断恢复)。
- 工具、提示词、预算或恢复变化按 [Agent 改进方法](../docs/development/agent-improvement.md)从复现失败提出假设，整体提升须有开发集对照和隔离来源确认。
