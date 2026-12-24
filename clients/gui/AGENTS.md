# GUI、共享网页与 Electron

- 视觉或组件改动先读 [DESIGN.md](../../DESIGN.md) 和 [areal-ui-guide](packages/ui-web/skills/areal-ui-guide/SKILL.md)，复用 `@areal/ui-web` 与 `tokens.json`。错误文案或通知接线跑 `node clients/gui/scripts/ui-honesty-lint.mjs` 与 `node clients/gui/scripts/copy-budget.mjs`。
- 桌面和网页共用 Renderer 与 Host 协议。Renderer 只投影权威状态，禁止另建客户端意图 WAL、维护两套停机账本或用错误字符串正则推断结果。仅平台适配层访问 preload。
- Main/preload 新增原生能力先登记 [shell-capabilities.ts](packages/workbench/client/desktop-contract/shell-capabilities.ts)，写明桌面专属原因，`transitional` 只减不增。改 `desktop-contract` 请求或回执校验须对齐 [Host schema](../../schemas/areal-host-protocol-v1.json) 并跑 `make host-protocol-fast`。
- 新源码用 TypeScript，Main 构建为 CommonJS。新增 `.mjs` / `.cjs` 仅限登记的测试。生产代码不依赖测试模块，依赖修补放 [patches](patches/)。
- UI 改动按[分层验证](../../.agents/skills/verify/SKILL.md)用隔离真实窗口核对用户尺寸、主题、交互和前后截图。共享行为优先跑网页旅程，窗口、焦点、工具和生命周期须用隔离 Electron。替换安装包见[验收指南](README.md#候选构建与安装包验收)。
- 桌面布局、动效、阅读位置或输入交互发审前用已安装的 `ux-verifier` 加 `--always-l3-fast` 跑相关旅程。输入法、窗口控件和触控板另做原生冒烟。
- 审查时按原连接、代际和 `viewId` 核对迟到结果。检查第三方页面隔离、断连撤销原生资源及[停止回执向量](../../schemas/host-lifecycle-contract-vectors.json)，窗口消失不能证明后台已退出。
