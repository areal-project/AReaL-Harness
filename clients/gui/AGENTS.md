# GUI、共享网页与 Electron

- 视觉、布局、样式或新组件改动前，先读根目录 [DESIGN.md](../../DESIGN.md)（审美宪法与品味纠偏）与 `areal-ui-guide` Skill，复用 `@areal/ui-web` 与 `tokens.json`（历史细节索引在 [design-system/README.md](design-system/README.md)），并按用户实际尺寸核对相关主题和交互、保留前后截图。纯错误文案或已有通知组件（如 `FeedbackNotice`）接线直接跑 `node clients/gui/scripts/ui-honesty-lint.mjs` 与 `node clients/gui/scripts/copy-budget.mjs`，发审前确认 `tsc` 与目标单测通过。
- GUI 与网页共用 Renderer 和 Host 协议。Renderer 只消费投影，平台适配文件独占 preload 访问。Node/Electron、凭据读取和 Agent 执行循环留在各自拥有层。
- Electron Main/preload 承载原生能力及必要协议适配。新增能力先登记到 [shell-capabilities.ts](packages/workbench/client/desktop-contract/shell-capabilities.ts)，写明桌面专属原因。清单中的 `transitional` 只减不增。改动 `desktop-contract/*.ts`（如 `desktop-control.ts`）的请求或回执校验时，先对齐 [areal-host-protocol-v1.json](../../schemas/areal-host-protocol-v1.json) 并运行 `make host-protocol-fast`（执行协议生成检查与 `scripts/desktop-contract-types.test.cjs`）。GUI health 的职责、依赖与类型覆盖是门禁，规模变化用于审查。
- 新源码用 TypeScript，Main 构建为 CommonJS。新增 `.mjs` / `.cjs` 仅用于测试，使用 `.test` / `.spec` 后缀或登记到测试清单。生产代码不依赖测试模块。修改受控源码或 [patches/](patches/)，避免直接修改依赖安装目录。
- 桌面优先附着，普通退出只解绑。显式停机先持久化原请求，安装另查包占用。修改时，核对[后台生命周期](../../docs/design/backend-lifecycle.md)及[共享停止回执向量](../../schemas/host-lifecycle-contract-vectors.json)。
- 共享业务旅程优先跑网页的 `test:web-journeys`。原生窗口、焦点、工具连接及生命周期用隔离 Electron 验证。启动与数据隔离见 [GUI 指南](README.md)。为替换现装 GUI 打包时，按[候选构建与安装包验收](README.md#候选构建与安装包验收)核对现装源码、待合入提交和成品旅程。

- 改桌面布局、动效、阅读位置或输入栏交互，开 PR 前用已安装的 `ux-verifier` 加 `--always-l3-fast` 跑受影响旅程。涉及输入法、原生窗口控件或触控板时，再用 `orca computer` 跑轻量原生窗口冒烟（native-smoke.mjs / areal-native-smoke.mjs）。合并前核对最新改动的结果，注明跳过项。

## Code Review Rules

- 查迟到结果是否按原连接、代际和 viewId 核对归属，Main 断连是否撤销原生工具及资源。查未经登记的 IPC、第三方页面访问 bridge，以及桌面与网页遗漏同一共享行为的情况。
