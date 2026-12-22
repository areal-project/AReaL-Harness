**中文** | [English](browser-acceptance.en.md)

# 浏览器检查

本机选取的权限边界由 Host 回环测试、`test:browser-contracts` 和 `test:browser-annotations` 覆盖。`acceptance:mode-b` 检查普通表单、密码框和页面变化，`test:browser-candidate` 检查拒绝后的输入恢复及选取、引用和试改。

顶层工具和 47 个嵌套命令分别审计。命令套件使用真实 Core 审批，检查拒绝重放、安全定位输入、待决弹窗和受保护截图。43 个方法有安全用例。任意 evaluate（含 Playwright 与定位器求值）、recordingStart、recordingStatus（含 outputPath）和 recordingCancel 固定拒绝。

运行 `test:automation --suite browser`、观察隐私测试、`acceptance:mode-b`、`acceptance:headed` 及共享 Host 调度旅程。另行检查归档和隔离打包启动。

## 浏览器操作验收

原 42 行保持名称与顺序。41 行继续执行，另 1 行含所有者正式批准的退役项。配置的状态查询、clearCache 和 clearAll 仍可用。所有者正式决定停用 `importChrome`，在访问个人 Chrome 数据前固定拒绝。page、annotation、attach、document 分别对应 browser-feasibility、browser-annotations、browser-attach、html-document 套件。electron 对应 test:browser-candidate。

| 序号 | 操作 | 执行器 | 证据 |
|---|---|---|---|
| 1 | `setViewport` | `browser.page.command` | 调整到 400 × 600，缩放 1.5 倍 · page |
| 2 | `show` | `browser.session.subscribe` | 解码并绘制 JPEG · electron |
| 3 | `navigate` | `browser.page.command` | 提交第二个地址 · page |
| 4 | `back` | `browser.page.command` | 返回首项 · page |
| 5 | `forward` | `browser.page.command` | 恢复下一项 · page |
| 6 | `reload` | `browser.page.command` | 刷新后切换纪元 · page |
| 7 | `stop` | `browser.page.command` | 停止加载 · page |
| 8 | `state` | `browser.session.subscribe` | 投影保持原页面身份 · electron |
| 9 | `external` | `browser.profile.query / profile.command` | 校验当前网页地址后交给本机打开器 · page |
| 10 | `devtools` | `browser.profile.query / profile.command` | 拒绝无管理权请求，阻断采集，交还后恢复 · page |
| 11 | `openLink` | `browser.session.open` | 在隔离目标打开站点 · electron |
| 12 | `release` | `browser.close` | 等待清理确认 · electron |
| 13 | `claim` | `browser.control` | 重验画面后交还 Agent · page |
| 14 | `takeover` | `browser.control` | 排空原目标上的在途输入 · attach |
| 15 | `captureRegion` | `browser.capture` | 保存所属线程的视口 PNG · electron |
| 16 | `captureElement` | `browser.capture` | 裁剪选中元素 · electron |
| 17 | `selectElement` | `browser.select` | 按视口 CSS 坐标选取 · electron |
| 18 | `cancelElementSelection` | `browser.select` | 撤销选择 · electron |
| 19 | `checkElement` | `browser.check` | 核验 120 × 60 矩形 · document |
| 20 | `endRegion` | `browser.annotation.command` | 消费捕获并拒绝过期状态 · annotation |
| 21 | `beginStyleTrial` | `browser.annotation.command` | 绑定选中元素 · annotation |
| 22 | `applyStyleTrial` | `browser.annotation.command` | 增加试改版本 · annotation |
| 23 | `undoStyleTrial` | `browser.annotation.command` | 撤销修改 · annotation |
| 24 | `redoStyleTrial` | `browser.annotation.command` | 重做修改 · annotation |
| 25 | `styleTrialState` | `browser.annotation.query` | 读取当前版本 · annotation |
| 26 | `captureStyleTrialAfter` | `browser.annotation.command` | 试改后截图要求捕获权限 · annotation |
| 27 | `clearStyleTrial` | `browser.annotation.command` | 释放试改状态 · annotation |
| 28 | `newPage` | `browser.session.open` | 新建空白页 · electron |
| 29 | `selectPage` | `browser.page.command` | 选择原标签页 · page |
| 30 | `subscribe` | `browser.session.subscribe` | 接收状态和画面 · electron |
| 31 | `unsubscribe` | `subscription.close` | 确认退订 · page |
| 32 | `allowNextDownload` | `browser.transfer.command` | 仅授权前台页面的下一次下载 · page |
| 33 | `cancelFileHandoff` | `browser.transfer.command` | 撤销未使用的许可 · page |
| 34 | `cancelDownload` | `browser.transfer.command` | 按 ID 取消，在提供方验证传输中撤销 · page |
| 35 | `authorizeFrameOrigin` | `browser.transfer.command` | 绑定嵌入页、来源和版本 · page |
| 36 | `reloadFrameOrigin` | `browser.transfer.command` | 仅重载授权子帧 · page |
| 37 | `revokeFrameOrigin` | `browser.transfer.command` | 移除获授权的子帧 · page |
| 38 | `hide` | `subscription.close` | 停流并保留页面 · electron |
| 39 | `multi-tab` | `browser.page.command` | 两个标签页恢复为一个 · page |
| 40 | `openDocument / CSP` | `browser.transfer.command` | 拒绝越界访问，渲染授权 HTML · document |
| 41 | `browserData / profiles` | `browser.profile.query / profile.command` | 状态与清理已验证。所有者正式决定停用 importChrome · page |
| 42 | `file handoff` | `browser.transfer.command` | 一次性原生保存授权。系统面板确认待机主验收 · page |
