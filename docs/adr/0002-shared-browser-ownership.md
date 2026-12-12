**中文** | [English](0002-shared-browser-ownership.en.md)

# 共享浏览器的执行归属

**状态：桌面默认路径保留，Host 候选仅供隔离验证。**

Core 保留审批、工具结果和历史。默认桌面仍由 Electron Main 持有页面，Host 按原附件和专用 Core 连接转发。仅在隔离候选部署中，Host 的 BrowserService 独占指定项目的浏览器租约，管理页面、控制代次和命令回执。监督端负责独立 profile、页面操作和退出证明。执行器丢失时停止派发，禁止回落到 Main 或重放未知操作。

## 取舍

这种划分让定时任务在没有桌面进程时也能验证交接。观察连接与工具租约独立。候选采用监督端契约夹具，真实 Chromium 的操作通道及桌面切换仍待验收。旧 Electron 共享 profile 和 cookie 不复制、不删除、不自动迁移。用户须在各工作区重新授权和登录。

关联：[规格](../design/browser.md)、[契约](../api/browser.md)。
