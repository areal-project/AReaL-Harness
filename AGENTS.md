# AReaL Harness 开发指引

验收审阅后本地提交，未经授权不推送。

## 硬边界与授权

- **进程与隔离**：仅停本次记录 PID 或隔离目录归属进程，禁按名批量杀；隔离四主目录（`AREAL_GUI_USER_DATA`/`AREAL_CORE_HOME`/`AREAL_HARNESS_SERVICE_HOME`/`AREAL_HARNESS_HOME`），`~/.areal` 等真实数据仅复制进隔离目录，禁软链或回写。
- **凭据与沙箱**：凭据/票据不入 URL、提交、日志、CLI 参数或公开回执；沙箱探针仅限隔离临时路径，禁触真实用户文件。
- **须明确授权**：发布、真实凭据、写外部系统、破坏性 Git、大范围删除、Core Store 格式/迁移、移数据目录、改 CI 必需检查/hooks 或验收契约（列旧/新值、理由与反例）。
- **诚实门禁**：先定位首败区分回归/基线/阻塞；不跳测、削弱断言、放宽阈值/超时、重录基线或扩范围；缺证据留 `UNKNOWN` 并报未验项。早鸟 Beta 不降级（一次停机导入）；Agent 改进按隔离集修共享边界，禁按题号/隐藏评分器分支。

## 架构所有权

- `Runtime -> Core -> Host -> Clients`：Runtime 管执行/隔离/清理；Core 持项目 Thread/Turn/Task 与回执；项目服务管进程/锁/退出；单 Host 管认证、凭据、跨项目与调度。
- 跨层明确所有者、身份、代际与完成信号，消费权威状态；恢复查原回执并留 `UNKNOWN`；普通退出清本端，显式停机/换代核实原代退出、锁释放与后继身份。

## 触发索引

- **子系统**：[Core/Host](core/AGENTS.md) · [GUI/Electron](clients/gui/AGENTS.md) · [NSH](clients/nsh/AGENTS.md) · **审查**：[REVIEW.md](REVIEW.md)
- **技能**：[设计](.agents/skills/design-principles/SKILL.md) · [目标](.agents/skills/project-goals/SKILL.md) · [实证](.agents/skills/empirical-research/SKILL.md) · [审查](.agents/skills/code-review/SKILL.md) · [性能](.agents/skills/perf-analysis/SKILL.md) · [演进](.agents/skills/create-skill/SKILL.md)
- **契约与入口**：[测试](docs/development/testing.md) · `scripts/verify/verify-env.mjs --help` · [架构](docs/design/architecture.md) · [ADR 0017](docs/adr/0017-one-protocol-one-ui.md) · [ADR 0018](docs/adr/0018-detached-host-and-unified-vault.md) · [Host API](docs/api/host.md) · [本地服务](docs/api/local-service.md) · [Agent 改进](docs/development/agent-improvement.md) · [守卫表](docs/development/guardrails.md) · `make help`
