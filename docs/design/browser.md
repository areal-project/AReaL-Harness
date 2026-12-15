**中文** | [English](browser.en.md)

# Shared Browser：GUI 与 Harness 共同操作环境

工作区 Chromium 默认以无头模式运行。已验证桌面按侧栏尺寸调整 CSS 视口，使用 2 倍像素，运动中仅保留最新 JPEG，约 140 毫秒无变化后请求无损 PNG，静止时不重复发送。人工画面与受保护的截图分开采集。显式打开 DevTools 时只允许单标签页，在确认旧进程退出后用同一工作区资料启动可见窗口并重新加载地址，更新页面、文档和控制代际。未提交的表单状态可能丢失。

Core 负责审批、工具历史和线程媒体。Host BrowserService 负责工作区租约、连接与页面身份、控制轮次、授权及命令回执。Runtime 监督固定版本的 Chromium 工作进程。Electron 通过 Host 提交请求并绘制获授权的画面，Main 保留应用生命周期、通知与安全的系统打开器。提供方失联即停止派发。恢复时查询原回执，证据不足保留 UNKNOWN。

工作区分别持有持久配置，不自动迁移 Electron 共享配置。排空活动后，clearCache 保留登录状态，clearAll 删除本工作区站点数据。Host 校验配置代次并拒绝过期写入。本机开发者工具要求管理权限和人工独占，开启时暂停 Agent 操作、画面和截图。交还控制会关闭开发者工具，恢复前必须重新核验目标。

桌面断开后，健康提供方继续支持定时浏览器工具。准备、审批及单次执行始终绑定原 Core 连接、Turn、调用、计划摘要和代次围栏。提供方失联后结算本次运行，后续运行不再发布不可用工具。定时只读 describe 仍按发现处理，显式询问预设下的 describe 走审批流程。

## 截图与文件访问

观察按 AX 子节点顺序处理，跟踪匿名祖先污染，先过滤字段及子树，再计量和去重。只有同页、同一控制轮次、已批准且未过期的原生 GET 表单可以显示结果标题或 Ref，且来源、路径、参数名、值、重复次数及提交控件须完全一致。POST、密码、验证码、同值歧义、目标变化、分类失败及接管或导航中断均须脱敏。字段值与网址查询串始终隐藏。预览、工具、区域、元素及样式试改前后截图都在采集前后用隔离环境检查各帧及影子树。敏感字段、瞬态变化、不可读或超时均不输出字节、不生成媒体、不缓存像素。文本例外不扩大像素权限。

获授权的本机用户可在项目和线程对应的规范工作区内登记相对 HTML 路径。Host 拒绝符号链接和越界访问，核对文件身份并限制入口为 20 MiB。非透明 documentRef 绑定目标和代次。exactHtml 和 workspaceDirectory 强制执行 MIME、私有请求头及 CSP。Agent 另行审批并绑定文件摘要。不开放任意文件网址或目标路径。一次性下载要求前台焦点和用户亲自选址。取消、失焦、切换标签、系统选择器不可用或超过 64 MiB 都会中止并清理临时数据。

顶层工具和 47 个嵌套命令分别审计。命令套件使用真实 Core 审批，检查拒绝重放、安全定位输入、待决弹窗和受保护截图。43 个方法有安全用例。任意 evaluate（含 Playwright 与定位器求值）、recordingStart、recordingStatus（含 outputPath）和 recordingCancel 固定拒绝。两组退役决定仍须所有者在合并前确认。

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

## 首次使用

精简桌面、NSH 和 CLI 共用本机 Host 的固定摘要、安装锁和提供方。预览与浏览器设置展示运行时状态。本机 Electron 首屏显示、启动完成且项目已连接后，在空闲时检查状态。**设置 → 浏览器 → 自动准备浏览器** 默认开启。关闭开关或设置 `AREAL_DISABLE_BROWSER_PREFETCH=1` 启动可阻止后台下载，隔离验收环境默认关闭。关闭开关不打断正在进行的安装，可在面板中取消安装。

仅持有本代可写桌面票据的客户端可用 `{ "trigger": "desktopPrefetch" }` 调用 `browser.runtime.install`。Host 核验构建时固定的摘要与 HTTPS 来源。已就绪、配置缺失、失败或取消后均不自动下载。手动下载与预取共用同一操作。安装器在接收正文前遇到网络或服务端故障时最多尝试三次。界面不循环重试，不弹窗。用户可在面板重试或离线导入。

用户明确打开页面时，界面在安装期间保留工作区、会话、操作与网址。离开上下文、关闭面板或取消安装即失效。界面在请求页面前消费一次意图，不重放结果未知的打开请求，绘制首帧后才报告已连接。后台激活不打开面板、不改变焦点。NSH、CLI 与配对客户端仍须有权用户手动安装。远程网关、工具枚举、聊天和定时任务均不会触发下载。任务目录没有静态工具依赖标记，因此 `schedulePreflight` 对项目内已启用的定时任务保守提示，用户可提前安装。网页用户请联系本机管理员。
