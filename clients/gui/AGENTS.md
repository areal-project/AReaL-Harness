# GUI、共享网页与 Electron

- **设计系统**：视觉/组件改动先读 [DESIGN.md](../../DESIGN.md) 与 [areal-ui-guide](packages/ui-web/skills/areal-ui-guide/SKILL.md)，复用 `@areal/ui-web` 与 `tokens.json`。
- **仅投影权威状态**：桌面与网页共用 Renderer 与 Host 协议；Renderer 只投影权威状态，不建客户端意图 WAL、双停机账本或错误文本正则推断。
- **原生能力**：Main/preload 新增能力先登记 [shell-capabilities.ts](packages/workbench/client/desktop-contract/shell-capabilities.ts) 并写明桌面原因，`transitional` 只减不增。
- **验证与审查**：按[分层验证](../../.agents/skills/verify/SKILL.md)用隔离窗口核对（共享逻辑用网页，窗口/焦点/生命周期用 Electron，布局/动效/输入跑 `ux-verifier --always-l3-fast`）；审查按连接、代际、`viewId` 核对迟到结果与[停止回执向量](../../schemas/host-lifecycle-contract-vectors.json)，关窗不等于后台退出。
