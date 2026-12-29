# NSH 原生客户端

- [原生开发入口](README.md)与 [ADR 0017](../../docs/adr/0017-one-protocol-one-ui.md)界定原生能力。共享行为用 Host 协议和回执，禁止新增业务 IPC。
- 按[分层验证](../../.agents/skills/verify/SKILL.md#nsh)跑 Rust、强制 NSH 冒烟和隔离 Host。未带 `--require-nsh` 时缺少 CLI 也可能只查清单就成功，不能据此判定原生旅程通过。
- 仅隔离验证 runner 可读取同用户 `0600` 票据文件，正式扩展必须拒绝。改 `surfaceV2` 另验[模式 A](../../docs/api/host.md#模式-a-独立管理页)的父连接撤销和新文档绑定。

## Styling & Tokens

- 静态布局、间距、圆角、颜色、边框及 `hover:`、`active:`、`focus-visible:`、`selected:`、`group-hover:` 必须用 `class` / `classList` 和 `nsh.json` 的语义主题。颜色字面量只进令牌定义，界面禁用调色板类。
- 同一属性不能同时写状态类和内联样式。NSH 在普通类之后应用 `style`，会覆盖悬停背景、焦点边框等。用语义类，动态值用 `hoverStyle` / `focusVisibleStyle`。
- 明暗差异交给主题。`dark:` 权重 64 高于 `hover:` 的 34，会盖住悬停反馈。
- `style` 仅用于运行时几何、动画值、macOS 材质与多层阴影，复用 `ui-kit/`。运行 `npm --prefix clients/nsh run lint` 检查规则和存量上限。
