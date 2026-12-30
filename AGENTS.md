# AReaL Harness 开发指引

验收审阅后本地提交，未经授权不推送。

## 硬边界与授权

- **进程与隔离**：仅停本次记录 PID 或隔离目录归属进程，禁按名批量杀；测试/服务隔离四主目录（`AREAL_GUI_USER_DATA`/`AREAL_CORE_HOME`/`AREAL_HARNESS_SERVICE_HOME`/`AREAL_HARNESS_HOME`），`~/.areal` 等真实数据仅复制进隔离目录，禁软链或回写。
- **凭据与沙箱**：凭据/票据不入 URL、提交、日志、CLI 参数或公开回执；防御性沙箱探针仅限隔离临时路径，禁触真实用户文件。
- **须明确授权**：发布、真实凭据、写外部系统、破坏性 Git、大范围删除、Core Store 格式/迁移契约、移数据目录、改 CI 必需检查/hooks 及改验收契约（列旧/新值、理由与反例）。
- **诚实门禁与演进**：先定位首败区分回归/基线/阻塞；不跳测、削弱断言、放宽阈值/超时、重录基线或扩范围；缺证据留 `UNKNOWN` 并报未验项。早鸟 Beta 不支持降级（一次停机导入）；Agent 改进从公开/可复现失败修共享边界，保评测隔离与完整重试计量，不按题号/隐藏评分器分支。

## 架构所有权

- `Runtime -> Core -> Host -> Clients`：Runtime 管工具执行/隔离/清理；Core 持项目 Thread/Turn/Task 与回执；项目服务管进程/锁/退出；每用户单 Host 管认证、凭据、跨项目与调度。
- 跨层明确读写所有者、目标身份、代际与完成信号，经现有适配器消费权威状态。恢复查原回执并留 `UNKNOWN`；普通退出清本端，显式停机/换代核实原代退出、锁释放与后继身份。

## 触发索引

- **子系统**：[Core/Host](core/AGENTS.md) · [GUI/Electron](clients/gui/AGENTS.md) · [NSH](clients/nsh/AGENTS.md) · **审查**：[REVIEW.md](REVIEW.md)
- **技能/指南**：[分层验证](.agents/skills/verify/SKILL.md) · [测试选型](.agents/skills/testing/SKILL.md) · [测试指南](docs/development/testing.md) · [跨端](.agents/skills/cross-surface-feature/SKILL.md) · [Mac 验收](.agents/skills/mac-acceptance/SKILL.md)
- **契约**：[架构](docs/design/architecture.md) · [ADR 0017](docs/adr/0017-one-protocol-one-ui.md) · [ADR 0018](docs/adr/0018-detached-host-and-unified-vault.md) · [Host API](docs/api/host.md) · [本地服务](docs/api/local-service.md) · [Agent 改进](docs/development/agent-improvement.md) · [守卫表](docs/development/guardrails.md)
- **命令**：`make pre-review` · `make check-changed` · `make host-protocol-fast`（改 [schema](schemas/areal-host-protocol-v1.json) 先跑 `scripts/generate-host-protocol.py`） · `make baseline-diff BASE=<基准> CMD='<命令>'` · `scripts/check-docs.py` · `make check-refs`
