# Core、项目服务与 Host

- **所有权**：[Core](../docs/api/core.md) 管项目执行与回执，[项目服务](../docs/api/local-service.md) 管进程与锁，[Host](../docs/api/host.md) 管跨项目业务；分层验旧数据、失败与恢复。
- **生命周期**：改 `service_run.rs`、`stop.json`、`host.lock` 先查[后台生命周期](../docs/design/backend-lifecycle.md)与 [ADR 0018](../docs/adr/0018-detached-host-and-unified-vault.md)；自动回收在准入门内复核零需求，停机受理后仍验旧进程与租约退出。
- **回执与 `UNKNOWN`**：副作用前持久准入，按原主体、项目、操作与代际查回执，旧代禁写新状态；缺证据仅标该条 `UNKNOWN` 并保历史可读；重载回合失败不证工具未执行（[安全边界](../SECURITY.md#中断恢复)）。
- **Agent 改进**：工具/提示词/预算/恢复改动按 [Agent 改进方法](../docs/development/agent-improvement.md)以隔离开发集验证。
