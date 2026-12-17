**中文** | [English](gui-verification-architecture.en.md)

# GUI 体系化验证架构

本文档定义 AReaL-Harness GUI 的分层验证边界、唯一真相源拓扑、无 Electron Web 优先策略、独立盲审（L4）边界及旧脚本退役门槛。具体命令与现有入口见[测试指南](../development/testing.md)与[质量设计](../development/t3code-quality-design.md)。

## 一、核心原则

1. **按最低可观测边界分层**：状态机、协议与竞态问题在 L0/L1 拦截；共享工作台业务在 L2 的无 Electron Chromium + 真实 Host/Core 中验证；Electron（L3）只负责原生窗口、焦点/IME、`WebContentsView`、SnapShots、Keychain、跨进程退出交接与签名包升级。
2. **不新建冗余注册表**：复用既有唯一真相源，不另建平行的功能清单文件；覆盖缺口由清单与实跑证据动态计算。
3. **双视角断言与可证伪性**：每次写操作同时核对界面可见结果与 Core/磁盘/模型出站权威事实；替代路径上线或旧脚本退役前，须以注入已知错误会红的反例证伪。
4. **确定性门禁与探索盲审分离**：L4 独立盲审负责发现脚本测不到的体验与语义问题，绝不把模型主观评分接进必需 CI；可复现缺陷必须下沉为 L1–L3 回归或 `ux-checks` 规则。
5. **诚实汇报边界**：源码构建、签名安装包、确定性本地模型、真实供应商、Web、Electron 与移动端分别标注实际执行状态，不以局部绿灯冒充全端通过。

## 二、唯一真相源拓扑

| 所有者 | 权威内容 | 校验与消费关系 |
|---|---|---|
| [功能能力](../features.md) 与操作配方（`.agents/skills/verify-areal-harness/features/*.md`） | 产品支持承诺与用户视角可执行配方（前置条件、稳定语义句柄、双视角取证步、Gotchas） | `journey-manifest.json` 通过 `recipes` 声明引用与子能力锚点，由 `scripts/check-journeys.py` 校验文件受控存在、锚点有效及单文件变更联动选检。 |
| `clients/gui/scripts/journey-manifest.json` | 旅程 ID、触发路径、共享边界、适用面 `surfaces`、权威所有者、必需检查与 `terminalFacts` | 保持“一个业务证据 runner 归属一条旅程”；`python3 scripts/check-journeys.py --coverage` 动态输出 `旅程 × 入口 × 产物` 缺口视图与 `linuxWebCoreEligible` 资格。 |
| `clients/gui/scripts/test-manifest.json` 与 `scripts/ci-scope.py` | 可执行 `test:*` 命令、平台、真实依赖、diff→计划→分片映射 | `clients/gui/scripts/support/manifest-requirements.mts` 通过 AST 校验 `requires` 中的 `electron` 声明与脚本实际启动行为一致，阻断漏标与虚标；`ci-scope.py` 输出 `web_core_matrix` 供无 Electron 真实 Core 的 Linux 影子运行消费。 |
| 各 Runner 与 `scripts/verification-evidence.py` | 采集业务事实、权威态、截图与清理回执，导入并校验计划/源码身份与附件 SHA-256 | 证据显式记录实际 `actualSurface`、`ownerMode`（`headless-gui-source` / `electron-desktop`）与未验证边界。 |
| `clients/gui/packages/ui-web/skills/areal-ui-critique/SKILL.md` | L4 独立失忆盲审与交互机芯走查合同 | 消费实拍截图或无 Electron 隔离实例，按 Quick / Standard / Release 分级执行。 |

## 三、五层验证架构

- **L0 静态契约与卫生门禁（秒级）**：Schema/IPC 冻结、Design System Token/文案/诚实度 lint、Bundle 预算、`test-manifest` 双向与依赖一致性校验、`check-journeys` 路径与配方锚点校验。
- **L1 无浏览器逻辑与协议回放（秒级）**：Renderer 投影与缓存、Host Client 协议、Provider HTTP 回放、虚拟时间与里程碑（拒绝固定 `sleep`）。
- **L2 共享业务 Web 旅程与静态组件场景（主力回归层）**：
  - 静态组件/视觉巡检（`test:design`、`test:ui-audit`、`test:conversation-reading`）在纯 Chromium 运行；
  - 共享业务旅程（`test:web-journeys`、`test:ux-journeys`、`test:connection-recovery`、`test:queue`、`test:conversation-derivation`、`test:history`、`test:send-admission`、`test:content-reading`、`test:composer-predictions`、`test:task-catalog-cold`、`test:task-catalog-startup`、`test:model-selection-core`、`test:model-selection-defaults`、`test:conversation-continue`、`test:thread-schedules` 等）通过 `journey-fixture.mjs` 的 `launchWebWorkbench()` / `launchWebWorkbenchBrowser()`（真实 `areal` Host + 无头 `GuiSourceSession` + Chromium，零 Electron）运行；其中经 `main` 分支 `qualification: linux-web-core` 连续 10/10 通过的 7 套条目（`test:queue`、`test:conversation-derivation`、`test:model-selection-core`、`test:model-selection-defaults`、`test:ux-journeys`、`test:connection-recovery`、`test:web-journeys`）已全部从 macOS `smoke` 分片正式迁入 Linux 必选门禁 `gui-web-core`，剩余 macOS `smoke` 收口为 3 个均衡原生 Electron 分片，后续新增待准入条目继续通过 `scripts/ci-scope.py` 输出的 `web_core_matrix` 进入 Linux 影子通道 `gui-web-core-shadow`；
  - `clients/gui/scripts/ux-checks.mjs` 提供按 `locale`、`region`、实体作用域、DOM 实例嵌套与动作起算时间精确判定的 UX 探针及可审计豁免。
- **L3 原生外壳、故障注入与状态机探索**：保留真实依赖 Electron 原生能力的测试与签名包/升级/旧数据验收；高危状态机复用 `connection-recovery-explore.mjs` 的有界随机序列、同错缩减与纯数据回放机制；Mobile 在定位受控源码与构建产物后接入 Relay、模拟器与真机证据，不以窄屏 Chromium 冒充；候选发布阶段通过 `make release-acceptance-summary`（`scripts/release-acceptance-summary.py`）在同一候选提交与产物 SHA 下统一汇总源码、Linux 影子资格、签名 `.app`、升级恢复、隔离旧数据、脱敏真模型、L4 Release 盲审与移动端证据，缺项严格保持 `unverified`。
- **L4 Agentic Evaluator 独立盲审与探索（非 CI 阻断）**：零上下文只读子代理，遵守 3 轮成本上限与不可篡改边界，将可复现缺陷持续沉淀为 L1–L3 回归资产。

## 四、旧脚本安全退役门槛与结果指标

删除任何既有 Electron 专项脚本前，必须同时满足四项条件：
1. 旧脚本每项独有断言均有明确新归属（无法等价替换的原生断言必须保留）；
2. 同一注入反例在新路径的同一业务断言上稳定失败；
3. 正常路径在新路径通过且清理回执完整；
4. 实测首错业务反馈时间或累计 runner 分钟数确有改善。

体系健康度按四组结果指标度量（不以测试条数或 Electron 标签占比作 KPI）：
1. 同类逃逸缺陷复发数，及已确认逃逸中“原错误实现必红”的回归占比；
2. 同一旅程的首个**业务**失败反馈时间、累计 runner 分钟与夹具启动占比；
3. 固定源码身份下的首跑失败、环境阻塞、仅重试通过分别计数；
4. 高风险旅程按 `终态事实 × 实际入口 × 候选产物` 的有效证据覆盖。
