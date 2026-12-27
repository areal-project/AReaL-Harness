# 浏览器自动化

此包将 ZCode `3c5b227649371507ddc4eb46ac5133afe6db1cab` 的已实现 IAB 命令接入 AReaL 的 Core 审批和现有 Preview。来源为 [zai-org/ZCode](https://github.com/zai-org/ZCode)。[English](README.en.md)。

`src/upstream/browser` 保留执行器及其完整 16 文件依赖闭包、WebM 录制器和透明窗口截图初始化算法。`src/upstream/schema` 保留严格运行时 schema。`recordingScenario.ts` 提取上游 BrowserGuestManager 的录制动作算法。原始文件 SHA-256、源路径和适配说明见 `UPSTREAM.json`。Apache-2.0 许可见 `LICENSE-ZCODE`，第三方说明见 `NOTICE`。

## 执行边界

Host BrowserService 管理页面租约、输入控制和授权。固定摘要的工作进程通过 `modeBTools.ts` 分派工具，由 `modeBCommands.ts` 校验嵌套命令。预览和保存图片使用同一截图保护。保留上游输入模式供校验使用。应用不再通过 Electron 执行目标页面操作。

测试覆盖 47 个命令名。任意 JavaScript 求值及三个录制方法固定拒绝，正式退役待所有者确认。Playwright 操作不能绕过限制。浏览器配置按工作区持久化，Chrome 导入已退役。

执行 `pnpm run build`、`pnpm run check` 和 `pnpm run acceptance:mode-b`。使用 `pnpm run acceptance:headed` 验证实屏坐标和焦点。在 GUI 目录将 AREAL_TEST_BIN_DIR 指向调试构建目录后运行 `pnpm run test:automation --suite browser`。
