**中文** | [English](browser.en.md)

# Browser v1 契约

新建桌面标签时，工具栏在本地接收输入，启动期间只显示空白引导。项目、会话和本次打开意图共同持有草稿。回车提交的地址在原页面确认后按页面与文档代际导航一次。切换会话或关闭面板会撤销未派发的导航。未确认的打开保留草稿，刷新时查询原操作。

Host 在当前部署内按规范路径、设备号、inode、字节数、纳秒级修改和状态变更时间、模式及预期 SHA-256 复用可执行文件校验。独立运行时的清单验证可供本次启动复用。每次创建会话、查询或操作浏览器配置文件时，Host 都会重新打开文件核对身份，变化时重新计算哈希。新进程中的 Rust worker 独立验证 Node、脚本和 Chromium。

本机交互桌面打开项目会话，或关闭浏览器且确认清理后，Host 可提示已就绪的运行时预建一个空白页。每个 Host 至多保留一个待机实例，不创建控制权、Core 租约或页面订阅。工作区、项目、主体和服务代次匹配的首次打开可接管它。派发前探测失败时走冷启动。待机就绪 240 秒后回收，重复提示不续期。切换项目、项目停止或休眠、清理配置、打开开发者工具或独立窗口、Host 退出都会撤销待机。

构建 Core 和 GUI 后，用 `AREAL_TEST_BIN_DIR="$PWD/target/debug" pnpm --dir clients/gui bench:browser-startup` 在隔离 Electron 中测量 30 组冷启动、同会话新标签和命中待机的新会话。从点击加号起算，记录实际输入、打开回执、首帧绘制和目标网页像素可见的耗时。worker READY 包含通知到达渲染进程的耗时。

交互桌面在同一连接上协商 `browserInteractiveV1` 后，通过 `browser.page.command` 的 `op=input` 发送单个 `mouse`、`wheel`、`key`、`insertText` 或 `resize` 事件。坐标为 CSS 像素，输入法只提交已确认文本。首次人工操作自动请求 `browser.control.take`，等待在途动作排空并以原命令 ID 查询回执，再用新 fence 操作。布局调整不抢占控制权。事件不能携带脚本或任意 CDP 方法。

本机交互桌面的 `hybrid` 帧订阅通过 `browser.updated.navigation` 接收当前文档的 HTTP(S) 地址或 `about:blank`、标题、前后退能力和开发者工具状态。地址为 blob、data 或超过 8192 字节时隐藏地址和标题，保留历史能力。Host 按订阅流和页面代次核对并去重，只在本机发送，普通订阅和命令回执不含此字段。开发者工具打开期间暂停画面，关闭工具后恢复。

**本机人工发现。** 协商 `browserTransferV1` 后，`browser.transfer.command` 的两个封闭操作均要求当前人工独占的 fence、`userIntent: true`、本机工作台授权和新的命令 ID。`discoverFrames` 最多返回 64 个跨源直属子帧，每行只有 `frameId`、精确的 HTTP(S) 来源、`revision` 和 `documentGeneration`。授权、重载、撤销都绑定选中的行。`registerDocument` 接受工作区内 HTML 文件的相对路径和明确的 `exactHtml` 或 `workspaceDirectory` 范围，仅返回绑定项目、线程与当前代际的 `documentRef`。拒绝绝对路径、目录穿越、符号链接、已变化的文件和超过 20 MiB 的入口。`openDocument` 继续执行 MIME 白名单与 CSP。Agent 工具和配对设备均无权调用这两个操作。

工作区独立订阅状态，窗口或面板隐藏时只关闭帧订阅。订阅快照和标签变化的 `browser.updated` 可携带同一版本的 `pages`（仅页面引用），客户端据此同步代理新增、切换和关闭的标签。

**BrowserService。** 协商 `browserServiceV1` 后用 `browser.session.open` 新建，用 `browser.session.subscribe` 取得原子快照。按 sequence 消费 `browser.updated`，断序或收到 `browser.invalidated` 时重订。用 `subscription.close` 解除本连接的订阅。显式用户授权的 `browser.control.take` 排空后才进入 human。此时 `browser.capture` 返回线程 PNG 媒体引用，`browser.select` 按捕获选取或取消，`browser.check` 只核对同文档几何。用最新 fence 调用 `browser.control.release` 或 `browser.close`。未确认的清理保留 UNKNOWN。

[Host](host.md) 逐组协商方法。[协议](../../schemas/areal-host-protocol-v1.json) 定义封闭操作。

| 方法 | op |
| --- | --- |
| `browser.page.command` | setViewport、navigate、back、forward、reload、stop、selectPage、createTab、closeTab |
| `browser.annotation.command` | endRegion、beginStyleTrial、applyStyleTrial、undoStyleTrial、redoStyleTrial、captureStyleTrialAfter、clearStyleTrial |
| `browser.annotation.query` | styleTrialState（fence、trialId） |
| `browser.transfer.command` | discoverFrames、registerDocument、allowNextDownload、cancelFileHandoff、cancelDownload、authorizeFrameOrigin、reloadFrameOrigin、revokeFrameOrigin、openDocument、fileHandoff |
| `browser.profile.command` | clearCache、clearAll、importChrome、external、devtools、standalone |
| `browser.profile.query` | status（projectId、serviceGeneration） |

本机桌面可显式调用 `standalone` 打开独立登录窗口，权限与 `devtools` 一致。隐藏模式只支持单标签，确认旧进程退出后用同一资料目录重新打开地址，页面、文档和控制代次各增加一，未提交的表单不会保留。已显示的窗口直接激活。

Host 从已校验请求推导 op、权限和目标身份，与语义摘要、准入授权版本一起写入日志。读取要求 observe 和 view，写入另需 submit 和 browse，帧、截图和试改截图另需 capture。清理另需 manage。DevTools 仅限本机人工控制并要求 manage。重复请求与恢复均按原目标合并准入和当前权限要求，撤权后不返回敏感结果。缺乏证据时保留 UNKNOWN，不重复派发。

status 无需页面，返回 target、profileGeneration 和 busy。清理携带项目、服务代次、profileId 和 expectedProfileGeneration。先查同一主体和项目的原命令，异参返回 ID_CONFLICT。成功回执须匹配 commandId、method、op 和原 target（projectId、serviceGeneration、workspaceId、providerGeneration、profileId），admissionState 为 accepted、submissionUnknown 为 false、completed 为 true，previousProfileGeneration 等于请求代次且 profileGeneration 恰好增加一代。external 和 devtools 仍需页面 fence。

Core 负责审批、工具历史和线程媒体。Host BrowserService 负责工作区租约、连接与页面身份、控制轮次、授权及命令回执。Runtime 监督固定版本的 Chromium 工作进程。Electron 通过 Host 提交请求并绘制获授权的画面，Main 保留应用生命周期、通知与安全的系统打开器。提供方失联即停止派发。恢复时查询原回执，证据不足保留 UNKNOWN。

托管运行时按工作区、项目和主体分隔持久配置。旧工作区共享配置缺少项目和主体归属，保留在原处，首次使用新分区需要重新登录。排空活动后，clearCache 保留登录状态，clearAll 删除当前分区站点数据。Host 校验配置代次并拒绝过期写入。本机开发者工具要求管理权限和人工独占，开启时暂停 Agent 操作、画面和截图。交还控制会关闭开发者工具，恢复前必须重新核验目标。

如需清理旧版托管运行时的共享登录资料，先退出应用、Host 和所有相关 Chromium 实例。确认同一工作区的所有使用者都同意删除。将下方 `home` 改为原 Host 数据根目录，`workspace` 改为原工作区路径，用原系统用户运行 Python 3。脚本用原 Host 身份和 `local-desktop` 域定位旧目录并检查目录锁。

```python
import fcntl, hashlib, json, os, stat
from pathlib import Path

home = Path("~/.areal").expanduser().resolve(strict=True)
workspace = Path("/absolute/path/to/workspace").resolve(strict=True)
host = json.loads((home / "host/identity.json").read_text())
uid = os.geteuid()
key = json.dumps([uid, host, str(workspace), "local-desktop"],
                 ensure_ascii=False, separators=(",", ":")).encode()
directory = home / "browser" / ("workspace-" + hashlib.sha256(key).hexdigest())
for path in (directory.parent, directory):
    info = path.lstat()
    if path.resolve(strict=True) != path or info.st_uid != uid or info.st_mode != (stat.S_IFDIR | 0o700):
        raise SystemExit("Unexpected profile path or permissions")
fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
if os.path.lexists(directory / "data/SingletonLock"):
    raise SystemExit("Chromium lock present")
print(directory)
```

如脚本报错，请停止清理。核对输出路径后，保持 Host 离线，仅将打印出的单个目录移入废纸篓并清空。旧目录可能包含 Cookie 和站点令牌。当前分区仍用 `clearAll` 清除。

## 本地 HTML 文档

获授权的本机用户可在项目和线程对应的规范工作区内登记相对 HTML 路径。Host 拒绝符号链接和越界访问，核对文件身份并限制入口为 20 MiB。非透明 documentRef 绑定目标和代次。exactHtml 和 workspaceDirectory 强制执行 MIME、私有请求头及 CSP。Agent 另行审批并绑定文件摘要。不开放任意文件网址或目标路径。一次性下载要求前台焦点和用户亲自选址。取消、失焦、切换标签、系统选择器不可用或超过 64 MiB 都会中止并清理临时数据。

## 观察与审批

观察按 AX 子节点顺序处理，跟踪匿名祖先污染，先过滤字段及子树，再计量和去重。只有同页、同一控制轮次、已批准且未过期的原生 GET 表单可以显示结果标题或 Ref，且来源、路径、参数名、值、重复次数及提交控件须完全一致。POST、密码、验证码、同值歧义、目标变化、分类失败及接管或导航中断均须脱敏。字段值与网址查询串始终隐藏。预览、工具、区域、元素及样式试改前后截图都在采集前后用隔离环境检查各帧及影子树。敏感字段、瞬态变化、不可读或超时均不输出字节、不生成媒体、不缓存像素。文本例外不扩大像素权限。

本机用户点击选取元素、截取选中元素或截取试改结果时，桌面可在 `browser.capture`（仅 `viewport`、`element`）或 `captureStyleTrialAfter` 请求中附加 `userIntent: true`。Host 核验页面创建时与当前连接的桌面票据、`browserInteractiveV1`、人工独占代际和 capture 权限，按原命令授权并按同一权限核对回执。此时允许普通表单和敏感词，视口 PNG 可能包含可见的表单内容，并保存到当前线程。密码框、标记为密码、一次性验证码、卡号或安全码的自动填充字段、文字受遮蔽的输入控件、闭合影子树、不可读子帧、采集期间的 DOM 变化或超时仍会阻止截图。Agent、配对设备、远程连接和其他截图继续执行完整表单与敏感词检查。

顶层工具和 47 个嵌套命令分别审计。命令套件使用真实 Core 审批，检查拒绝重放、安全定位输入、待决弹窗和受保护截图。43 个方法有安全用例。任意 evaluate（含 Playwright 与定位器求值）、recordingStart、recordingStatus（含 outputPath）和 recordingCancel 固定拒绝。两组退役决定仍须所有者在合并前确认。

桌面断开后，健康提供方继续支持定时浏览器工具。准备、审批及单次执行始终绑定原 Core 连接、Turn、调用、计划摘要和代次围栏。提供方失联后结算本次运行，后续运行不再发布不可用工具。定时只读 describe 仍按发现处理，显式询问预设下的 describe 走审批流程。

## 10. 旧 Thread 与多客户端：新增 Core 接口

`areal/thread/tools/attach` 与 `areal/thread/observe` 已在源码实现。客户端通过 `areal/capabilities` 的方法列表和 `features.atomicObserve` 发现观察能力，通过 `features.browserToolAttachment` 和 `browserToolBundles` 发现追加能力；不修改固定 Codex 兼容 schema 的既有定义。GUI 重连与打开 Thread 先调用 `areal/thread/observe`，只恢复 Core 权威投影；旧 Core 未公布该方法时明确提示不支持，不用 `thread/resume` 偷取宿主。下一次空闲时明确发送可追加固定包；首次经 Core 批准的 `describe` 绑定页面。不能通过 `thread/resume` 抢宿主或改写历史，Core 仍执行宿主冲突检查。观察者的工具回执不能代替绑定宿主，页面操作不从 URL 或缓存事件重放。

| 方法 | 请求 | 语义 |
|---|---|---|
| `areal/thread/tools/attach` | requestId, threadId, expectedToolsetRevision, bundleId=`areal.browser.v1` | 仅 interact+tools 的可信部署客户端；Thread 空闲；原子追加部署固定工具包并绑定当前宿主；同名不同schema冲突；重复返回原结果 |
| `areal/thread/observe` | threadId | 原子历史/状态快照+后续增量；只需 observe 权限；不重绑 ToolHost，不改变现有 `thread/resume` 行为 |

`Thread.toolsetRevision` 可选，旧 Thread 缺省 0。固定 `areal.browser.v1` 包由 Core 定义；请求不传工具 schema。附加返回 `threadId`、`toolsetRevision`、`bundleId`。同一主体、方法和 `requestId` 的相同请求从 Thread 内持久回执返回原结果；输入不同返回冲突。忙碌、存档、版本不符、同名不同定义或持有既有客户端工具的其他在线宿主返回冲突。空客户端工具表不因共享创建连接仍在线而拒绝可信浏览器附件。此接口只追加部署包，已有工具和历史保持原样；业务工具由[工具宿主更新接口](core.md#dynamic-tools)替换；附加不结束 Turn 或发起新 Turn。

提交后 Core 发出 `areal/thread/tools/attached`，包含 `threadId`、新 `toolsetRevision` 与完整 `dynamicTools`；GUI 用该权威事件更新已有 Thread 投影，旧快照不能覆盖更新版本。工具回调仍由绑定的 Core 宿主和原生页认领校验，不依赖可能滞后的 GUI 投影。

当前 GUI 宿主只执行 `browser_v1`。含其他既有客户端动态工具的 Thread 仅在同一在线原宿主连接上允许追加；原宿主已断开时拒绝改绑，以免把那些工具交给不能执行它们的 GUI 回调。原有定义和历史仍可读。

Core 恢复旧 Thread 时移除活动工具表中可识别的已退役内建电脑工具，以及带历史外部电脑标记的对应回调，并推进工具表代次。原有 Turn 和回执保留。

可执行 Side Chat 从源会话继承仍在线、同一认证身份持有的 `browser_v1` 连接。源会话没有此绑定时，子会话从空工具表开始，后续可通过受控附件绑定浏览器。子会话回调使用自己的 Thread 和 Turn 身份。

存储版本从 12 提升至 13；新 Core 用默认 0 读取旧 Thread。旧 Core 拒绝 13 版记录；回退前应备份数据，并使用支持版本 13 的 Core 读取，禁止改写版本号或删去工具历史。旧 Core 未公布能力时明确报告 Browser 不可用。

支持 Browser 的新建 GUI Thread 登记固定 Dispatcher；旧 Thread 在下一次空闲时明确发送受控追加固定包，无需手动启用开关。CLI/TUI 作为观察者使用新 observe，不实现 Electron Driver。由已有 GUI ToolHost 服务的Thread可继续通过授权Core入口提交消息；GUI不存在时明确 Browser unavailable，不启动另一个Chrome。子Agent默认不继承父Thread浏览控制；共享只读历史不等于控制授权。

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

## 预装与离线导入

本机 Electron 默认在启动完成后准备缺少的浏览器运行时。在浏览器设置中关闭自动准备，或启动前设置 `AREAL_DISABLE_BROWSER_PREFETCH=1`。仅通过验证的桌面可在状态返回 `canPrefetch: true` 时使用 [Host 预取请求](host.md)。预取与手动安装共享下载、进度和取消操作，不自动打开页面。CLI、配对和远程客户端均无自动触发入口。

在本机运行 `areal-harness browser runtime status`。显式运行 `areal-harness browser runtime install` 使用构建时指定的 HTTPS 目录，可用 `--mirror <url>` 指定直接返回文件的镜像。离线使用 `areal-harness browser runtime import --archive <path> --descriptor <path>`。状态中的 `operationId` 可用于 `areal-harness browser runtime cancel --operation-id <id>`。`areal-harness browser runtime prune` 清理未使用的旧版本，保留当前固定版本和租用中的版本。CLI 不依赖 Electron。

`phase` 为 missing、installing、verified、starting、ready 或 draining。检查 `reason`、`restartRequired`、`digest`、`version`、`received`、`bytes`、`expandedBytes` 和 `installedVersions`。验证描述文件前容量为估算值。非交互浏览器请求缺少运行时时返回 `dependency_missing`、`prefetch` 及本地安装命令。
