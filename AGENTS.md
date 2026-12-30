# AReaL Harness 开发指引

验收并审阅 diff 后本地提交，未经授权不推送。

## 硬边界与授权

- **需明确授权**：发布、真实凭据、写外部系统、破坏性 Git、大范围删除、Core Store 格式/迁移契约、移动数据目录、改 CI 必需检查/hooks，以及修改验收契约（须列旧值、新值、理由与反例）。授权后直接执行。
- **诚实门禁**：失败先定位首败并区分回归、基线失败与环境阻塞；不跳测、不削弱断言、不放宽阈值/超时、不重录基线或扩范围；缺证据保留 `UNKNOWN` 并报告未验证项。
- **演进边界**：早鸟 Beta 不支持降级，迁移用一次停机导入，长期仅保留一套实现。Agent 改进基于公开任务与可复现失败修共享边界，保评测隔离与完整重试计量，不按题号或隐藏评分器切换策略。

## 架构所有权

- `Runtime -> Core -> Host -> Clients`：Runtime 负责工具执行/隔离/清理；Core 持有项目 Thread/Turn/Task 与回执；项目服务监督进程/锁/退出；每用户单 Host 负责认证、凭据、跨项目业务与调度唤醒。
- 跨层改动明确读写所有者、目标身份、代际与完成信号，经现有适配器消费权威状态。恢复查原操作权威回执并保留 `UNKNOWN`；普通退出只清本端，显式停机/换代核实原代退出、锁释放与后继身份。

## 触发索引

- **子系统**：[Core/Host](core/AGENTS.md) · [GUI/Electron](clients/gui/AGENTS.md) · [NSH](clients/nsh/AGENTS.md) · **审查**：[REVIEW.md](REVIEW.md)
- **技能与指南**：[分层验证](.agents/skills/verify/SKILL.md) · [测试选型](.agents/skills/testing/SKILL.md) · [测试指南](docs/development/testing.md) · [跨端](.agents/skills/cross-surface-feature/SKILL.md) · [Mac 验收](.agents/skills/mac-acceptance/SKILL.md)
- **契约**：[架构](docs/design/architecture.md) · [ADR 0017](docs/adr/0017-one-protocol-one-ui.md) · [ADR 0018](docs/adr/0018-detached-host-and-unified-vault.md) · [Host API](docs/api/host.md) · [本地服务](docs/api/local-service.md) · [Agent 改进](docs/development/agent-improvement.md) · [守卫表](docs/development/guardrails.md)
- **命令**：`make pre-review`（发审快检） · `make check-changed`（变更快检） · `make host-protocol-fast`（改 [areal-host-protocol-v1.json](schemas/areal-host-protocol-v1.json) 后先 `python3 scripts/generate-host-protocol.py` 再快检） · `make baseline-diff BASE=<基准> CMD='<命令>'` · `python3 scripts/check-docs.py` · `make check-refs`
